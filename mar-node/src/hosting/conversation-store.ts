import { MiniAppAdmission } from './mini-app-admission.js';
import { createConversationFileIndexes } from './conversation-file-index.js';
import { ConversationFileView } from './conversation-file-page.js';
import { upgradeConversationFiles } from './conversation-layout-upgrade.js';
import { withPinnedDirectory } from './conversation-file-identity.js';
import type { ConversationQuota } from './conversation-quota.js';
import {
  compareFiles,
  fileProjection,
  matchesPublishedFile,
  projectionId,
  safeFileTimestamp
} from './conversation-file-projection.js';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  conversationBrowserKey,
  conversationFileProjectionSchema,
  conversationDirectoryChangeSchema,
  memoryReadySchema,
  type MemoryReady,
  conversationManifestSchema,
  type ConversationFileProjection,
  type ConversationFilesInput,
  type ConversationFiles,
  type ConversationDirectoryBaseline,
  type ConversationDirectoryChange,
  type ConversationManifest
} from '@myagentroam/protocol';
import type { NodeDatabase } from '../database.js';
import { assertNodeRelations } from '../database-relations.js';

interface ConversationStoreOptions {
  readonly projectQuota?: ConversationQuota;
  readonly dataDirectory: string;
  readonly rootDirectory: string;
  readonly temporaryRootDirectory?: string;
  readonly nodeId: string;
  readonly database: NodeDatabase;
  readonly onDirectoryChangeQueued?: () => void;
}

export interface ConversationScratch {
  readonly root: string;
  readonly temporaryDirectory: string;
  readonly scratchDirectory: string;
}

export interface ConversationPaths {
  readonly conversationDirectory: string;
  readonly manifestDirectory: string;
  readonly manifestPath: string;
  readonly homeDirectory: string;
  readonly dataDirectory: string;
  readonly sandboxHomeDirectory: string;
  readonly filesDirectory: string;
  readonly temporaryRootDirectory: string;
  readonly runtimeDirectory: string;
  readonly templateBindingDirectory: string;
}

export interface ConversationMessageRecord {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly runId: string;
  readonly userTextPresent: boolean;
  readonly status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
  readonly createdAt: number;
  readonly updatedAt: number;
}

const CREATION_MARKER = '.creating';
const STORAGE_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{7,159}$/u;
const PROTOCOL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const CONVERSATION_TEMPORARY_DIRECTORY = 'myagentroam-hosted-conversations';

const outboxEntry = conversationDirectoryChangeSchema.or(memoryReadySchema);
interface ConversationTitleChange {
  readonly title: string;
  readonly final: boolean;
}

type ConversationDirectoryChangeDetails =
  | {
      readonly kind: 'created';
      readonly forkSourceId?: string;
      readonly clientRequestId: string;
      readonly createdAt: number;
      readonly templateName: string;
    }
  | { readonly kind: 'title'; readonly title: string; readonly final: boolean }
  | Pick<MemoryReady, 'kind' | 'memory'>
  | { readonly kind: 'activity'; readonly lastActivityAt: number }
  | {
      readonly kind: 'template';
      readonly previousTemplateId: string;
      readonly templateName: string;
    }
  | { readonly kind: 'deleted' };

/** Owns the private disk hierarchy that is authoritative for hosted conversations. */
export class ConversationStore {
  readonly templatesVersionsDirectory: string;
  readonly templatesPublishingDirectory: string;
  readonly usersDirectory: string;
  readonly garbageDirectory: string;
  readonly temporaryRootDirectory: string;
  private readonly temporaryNodeDirectory: string;
  private readonly bindingAcks = new EventTarget();
  // Last published revisions protect deletes and resolve opaque IDs; directories own the files.
  private readonly fileIndexes = createConversationFileIndexes();
  private readonly fileViews = new Map<string, ConversationFileView>();
  private readonly pendingFilePages = new Map<
    string,
    { key: string; request: Promise<ConversationFiles> }
  >();
  private readonly conversationMutations = new Map<string, Promise<void>>();

  readonly miniAppAdmission: MiniAppAdmission;
  constructor(private readonly options: ConversationStoreOptions) {
    this.miniAppAdmission = new MiniAppAdmission(options.database.raw);
    this.templatesVersionsDirectory = join(options.rootDirectory, 'templates', 'versions');
    this.templatesPublishingDirectory = join(options.rootDirectory, 'templates', 'publishing');
    this.usersDirectory = join(options.rootDirectory, 'users');
    this.garbageDirectory = join(options.rootDirectory, 'garbage');
    this.temporaryRootDirectory = resolve(
      options.temporaryRootDirectory ?? join(tmpdir(), CONVERSATION_TEMPORARY_DIRECTORY)
    );
    this.temporaryNodeDirectory = childPath(
      this.temporaryRootDirectory,
      opaqueStorageKey('node', 'myagentroam-hosted-node', options.nodeId)
    );
  }

  get rootDirectory(): string {
    return this.options.rootDirectory;
  }

  pendingDirectoryChanges(): readonly (ConversationDirectoryChange | MemoryReady)[] {
    const rows = this.options.database.raw
      .prepare(
        `SELECT pending.change_json
         FROM conversation_directory_changes AS pending
         WHERE NOT EXISTS (
           SELECT 1 FROM conversation_directory_changes AS earlier
           WHERE earlier.conversation_id=pending.conversation_id AND earlier.id<pending.id
         )
         ORDER BY pending.id`
      )
      .all() as SqlRow[];
    return rows.map((row) => {
      try {
        return outboxEntry.parse(JSON.parse(stringColumn(row.change_json)));
      } catch {
        throw new Error('CONVERSATION_STORAGE_INVALID');
      }
    });
  }

  get usesProjectQuota(): boolean {
    return this.options.projectQuota !== undefined;
  }

  async initialize(): Promise<void> {
    await this.options.projectQuota?.check();
    await mkdir(this.options.dataDirectory, { recursive: true, mode: 0o700 });
    await mkdir(this.options.rootDirectory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(this.options.rootDirectory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error('CONVERSATION_STORAGE_INVALID');
    const dataRoot = await realpath(this.options.dataDirectory);
    const storeRoot = await realpath(this.options.rootDirectory);
    if (!within(dataRoot, storeRoot) || dataRoot === storeRoot)
      throw new Error('CONVERSATION_STORAGE_INVALID');
    await rm(join(this.options.rootDirectory, 'recoverable-deleted'), {
      recursive: true,
      force: true
    });
    for (const directory of [
      join(this.options.rootDirectory, 'templates'),
      this.templatesVersionsDirectory,
      this.templatesPublishingDirectory,
      this.usersDirectory,
      this.garbageDirectory
    ]) {
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error('CONVERSATION_STORAGE_INVALID');
      const actual = await realpath(directory);
      if (!within(storeRoot, actual)) throw new Error('CONVERSATION_STORAGE_INVALID');
    }
    await this.recoverGarbage();
  }

  userStorageKey(userId: number): string {
    if (!Number.isSafeInteger(userId) || userId <= 0)
      throw new Error('CONVERSATION_NOT_AUTHORIZED');
    return `user_${createHash('sha256')
      .update(`myagentroam-hosted-user\0${this.options.nodeId}\0${userId}`)
      .digest('base64url')}`;
  }

  templateVersionDirectory(storageKey: string): string {
    return childPath(this.templatesVersionsDirectory, storageKey);
  }

  templatePublishingDirectory(storageKey: string): string {
    return childPath(this.templatesPublishingDirectory, storageKey);
  }

  conversationDirectory(userStorageKey: string, conversationStorageKey: string): string {
    const userDirectory = childPath(this.usersDirectory, userStorageKey);
    return childPath(join(userDirectory, 'sessions'), conversationStorageKey);
  }

  conversationStorageKey(conversationId: string): string {
    if (!PROTOCOL_ID.test(conversationId)) throw new Error('CONVERSATION_STORAGE_INVALID');
    return `conversation_${createHash('sha256')
      .update(`myagentroam-hosted-conversation\0${this.options.nodeId}\0${conversationId}`)
      .digest('base64url')}`;
  }

  async prepareConversationEnvironment(
    userId: number,
    conversationId: string,
    maxBytes?: number
  ): Promise<{
    readonly userStorageKey: string;
    readonly conversationStorageKey: string;
    readonly paths: ConversationPaths;
  }> {
    const userStorageKey = this.userStorageKey(userId);
    const conversationStorageKey = this.conversationStorageKey(conversationId);
    const paths = this.activePaths(userStorageKey, conversationStorageKey);
    const quota = this.options.projectQuota;
    if (quota) {
      if (maxBytes === undefined) throw new Error('CONVERSATION_STORAGE_INVALID');
      await this.ensureConversationParent(paths);
      // Install the marker atomically before the quota helper sees the final path.
      // A crash before rename leaves only disposable staging under garbage/.
      const staging = join(this.garbageDirectory, `creating-${randomUUID()}`);
      await mkdir(staging, { mode: 0o700 });
      try {
        await writeFile(join(staging, CREATION_MARKER), '', { mode: 0o600 });
        await rename(staging, paths.conversationDirectory);
      } catch (error) {
        await rm(staging, { recursive: true, force: true });
        throw error;
      }
      try {
        await mkdir(paths.homeDirectory, { mode: 0o700 });
        await mkdir(paths.dataDirectory, { mode: 0o700 });
        await quota.apply(userStorageKey, conversationStorageKey, maxBytes);
        await this.createConversationLayout(paths);
      } catch (error) {
        await rm(paths.conversationDirectory, { recursive: true, force: true });
        throw error;
      }
    } else await this.createConversationLayout(paths);
    return { userStorageKey, conversationStorageKey, paths };
  }

  pathsForConversation(userId: number, conversationId: string): ConversationPaths {
    const manifest = this.requireConversation(userId, conversationId);
    return this.activePaths(manifest.userStorageKey, manifest.conversationStorageKey);
  }

  pathsForManifest(manifest: ConversationManifest): ConversationPaths {
    const current = this.requireConversationById(manifest.id);
    if (
      current.userStorageKey !== manifest.userStorageKey ||
      current.conversationStorageKey !== manifest.conversationStorageKey
    )
      throw new Error('CONVERSATION_STORAGE_INVALID');
    return this.activePaths(current.userStorageKey, current.conversationStorageKey);
  }

  findConversationById(conversationId: string): ConversationManifest | undefined {
    if (!PROTOCOL_ID.test(conversationId)) return undefined;
    const row = this.options.database.raw
      .prepare('SELECT * FROM hosted_conversations WHERE id=?')
      .get(conversationId) as SqlRow | undefined;
    return row === undefined ? undefined : conversationManifest(row);
  }

  inactiveCleanupCandidates(cutoffAt: number) {
    if (!Number.isSafeInteger(cutoffAt) || cutoffAt < 0)
      throw new Error('CONVERSATION_INPUT_INVALID');
    return (
      this.options.database.raw
        .prepare(
          `SELECT h.*,d.user_id FROM hosted_conversations h JOIN conversation_directory_state d ON d.conversation_id=h.id AND d.deleted=0
           WHERE h.node_id=?
             AND h.status='ACTIVE'
             AND last_activity_at<?
           ORDER BY last_activity_at,id`
        )
        .all(this.options.nodeId, cutoffAt) as readonly SqlRow[]
    ).map((row) => ({ manifest: conversationManifest(row), userId: numberColumn(row.user_id) }));
  }

  async conversationStorageBytes(manifest: ConversationManifest): Promise<number> {
    const paths = this.pathsForManifest(manifest);
    await this.assertConversationLayout(paths);
    return directorySize(paths.conversationDirectory);
  }

  async hostedStorageUsedBytes(): Promise<number> {
    return directorySize(this.options.rootDirectory);
  }

  async prepareConversationTemporaryDirectory(
    userId: number,
    conversationId: string
  ): Promise<string> {
    return (await this.prepareScratch(this.requireConversation(userId, conversationId)))
      .temporaryDirectory;
  }

  // A read may locate an existing scratch file but must not recreate cleared directories.
  scratchPaths(
    owner: Pick<ConversationManifest, 'userStorageKey' | 'conversationStorageKey'>
  ): ConversationScratch {
    const root = childPath(
      childPath(this.temporaryNodeDirectory, owner.userStorageKey),
      owner.conversationStorageKey
    );
    return { root, scratchDirectory: join(root, 'scratch'), temporaryDirectory: join(root, 'tmp') };
  }

  async prepareScratch(
    owner: Pick<ConversationManifest, 'userStorageKey' | 'conversationStorageKey'>
  ): Promise<ConversationScratch> {
    const paths = this.scratchPaths(owner);
    await this.ensureTemporaryRoot(paths.root);
    await this.ensureDirectory(paths.temporaryDirectory, paths.root);
    await this.ensureDirectory(paths.scratchDirectory, paths.root);
    return paths;
  }

  /** Older manifests may lack an outbox cursor. Only a matching Server entry can seed it;
   * never rewind a live cursor or replace a tombstone with a stale request. */
  restoreDirectoryBinding(
    userId: number,
    conversation: ConversationManifest,
    baseline: ConversationDirectoryBaseline
  ) {
    const db = this.options.database.raw;
    if (
      db
        .prepare('SELECT 1 FROM conversation_directory_state WHERE conversation_id=?')
        .get(conversation.id)
    )
      return;
    const queued = this.commitDirectoryMutation(() => {
      db.prepare(
        'INSERT INTO conversation_directory_state(conversation_id,user_id,version) VALUES (?,?,?)'
      ).run(conversation.id, userId, baseline.sourceVersion);
      return (
        baseline.templateId !== conversation.templateId &&
        this.appendDirectoryChange(db, conversation.id, conversation.templateId, {
          kind: 'template',
          previousTemplateId: baseline.templateId,
          templateName: conversation.templateName
        })
      );
    });
    if (queued) this.notifyDirectoryChangeQueued();
  }

  /** Ordered delivery makes the latest pending binding sufficient, even behind unrelated changes. */
  async waitForDirectoryBinding(conversationId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const pending = this.options.database.raw
      .prepare(
        `SELECT version FROM conversation_directory_changes
         WHERE conversation_id=? AND channel='directory'
           AND json_extract(change_json,'$.kind') IN ('created','template')
         ORDER BY version DESC LIMIT 1`
      )
      .get(conversationId) as SqlRow | undefined;
    if (!pending) return;
    const timeout = AbortSignal.timeout(15_000);
    try {
      await once(this.bindingAcks, `${conversationId}:${numberColumn(pending.version)}`, {
        signal: AbortSignal.any([signal, timeout])
      });
    } catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted)
        throw Object.assign(
          new Error('Conversation directory sync timed out before the schedule request was sent.'),
          {
            code: 'CONVERSATION_DIRECTORY_SYNC_TIMEOUT'
          }
        );
      throw error;
    }
  }

  acknowledgeDirectoryChange(
    conversationId: string,
    version: number,
    channel: 'memory' | 'directory' = 'directory'
  ): boolean {
    const database = this.options.database.raw;
    database.exec('BEGIN IMMEDIATE');
    try {
      const row = database
        .prepare(
          `SELECT change_json FROM conversation_directory_changes
           WHERE conversation_id=? AND version=? AND channel=?`
        )
        .get(conversationId, version, channel) as SqlRow | undefined;
      if (row === undefined) {
        database.exec('COMMIT');
        return false;
      }
      const change = outboxEntry.parse(JSON.parse(stringColumn(row.change_json)));
      const result = database
        .prepare(
          'DELETE FROM conversation_directory_changes WHERE conversation_id=? AND version=? AND channel=?'
        )
        .run(conversationId, version, channel);
      if (Number(result.changes) !== 1) {
        database.exec('COMMIT');
        return false;
      }
      if (change.kind === 'deleted')
        database
          .prepare(
            `DELETE FROM conversation_directory_state
             WHERE conversation_id=? AND version=? AND deleted=1
               AND NOT EXISTS (
                 SELECT 1 FROM conversation_directory_changes WHERE conversation_id=?
               )`
          )
          .run(conversationId, version, conversationId);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    if (channel === 'directory')
      this.bindingAcks.dispatchEvent(new Event(`${conversationId}:${version}`));
    return true;
  }

  async permanentDeleteConversation(
    conversationId: string,
    options?: { readonly measureReleasedBytes: boolean }
  ): Promise<{
    readonly conversation: ConversationManifest;
    readonly releasedBytes: number;
  }> {
    return this.withConversationMutation(conversationId, async () => {
      const conversation = this.requireConversationById(conversationId);
      const paths = this.pathsForManifest(conversation);
      await this.assertConversationLayout(paths);
      const source = paths.conversationDirectory;
      // Measure only for a requested cleanup report, under the same lock and validation as deletion.
      const releasedBytes = options?.measureReleasedBytes ? await directorySize(source) : 0;
      const garbage = join(
        this.garbageDirectory,
        `${conversation.conversationStorageKey}-${randomUUID()}`
      );
      if (!within(this.garbageDirectory, garbage)) throw new Error('CONVERSATION_STORAGE_INVALID');
      await rename(source, garbage);
      const database = this.options.database.raw;
      try {
        const queued = this.commitDirectoryMutation(() => {
          const queued = this.appendDirectoryChange(
            database,
            conversation.id,
            conversation.templateId,
            {
              kind: 'deleted'
            }
          );
          this.adjustVersionReferences(versionReferences(conversation), []);
          database
            .prepare('DELETE FROM hosted_conversation_messages WHERE conversation_id=?')
            .run(conversation.id);
          database
            .prepare('DELETE FROM browser_bookmarks WHERE browser_scope=?')
            .run(conversationBrowserKey(conversation.id, conversation.templateId));
          const deleted = database
            .prepare('DELETE FROM hosted_conversations WHERE id=?')
            .run(conversation.id);
          if (Number(deleted.changes) !== 1) throw new Error('CONVERSATION_STORAGE_INVALID');
          return queued;
        });
        if (queued) this.notifyDirectoryChangeQueued();
      } catch (error) {
        await rename(garbage, source).catch(() => undefined);
        throw error;
      }
      this.fileViews.get(conversation.id)?.invalidate();
      this.fileViews.delete(conversation.id);
      await rm(garbage, { recursive: true, force: true }).catch(() => undefined);
      await this.removeTemporaryDirectory(conversation);
      return { conversation, releasedBytes };
    });
  }

  /** A lagging outbox or an unconsumed batch prevents automatic history retirement. */
  memoryVersion(conversationId: string) {
    const row = this.options.database.raw
      .prepare(
        'SELECT memory_version FROM conversation_directory_state WHERE conversation_id=? AND deleted=0'
      )
      .get(conversationId) as SqlRow | undefined;
    return row ? numberColumn(row.memory_version) : undefined;
  }

  /** Use the existing ordered outbox for settlement metadata, never prompts or summaries. */
  reportMemory(conversation: ConversationManifest, memory: MemoryReady['memory']) {
    const db = this.options.database.raw;
    db.exec('BEGIN IMMEDIATE');
    let queued = false;
    try {
      queued = this.appendDirectoryChange(db, conversation.id, conversation.templateId, {
        kind: 'memory',
        memory
      });
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    if (queued) this.notifyDirectoryChangeQueued();
  }

  async advanceLastActivity(
    conversationId: string,
    activityAt: number
  ): Promise<ConversationManifest> {
    if (!Number.isSafeInteger(activityAt) || activityAt < 0)
      throw new Error('CONVERSATION_INPUT_INVALID');
    return this.withConversationMutation(conversationId, async () => {
      const current = this.requireConversationById(conversationId);
      const nextActivityAt = Math.max(current.lastActivityAt, activityAt);
      const nextUpdatedAt = Math.max(current.updatedAt, activityAt);
      if (nextActivityAt === current.lastActivityAt && nextUpdatedAt === current.updatedAt)
        return current;
      return this.saveConversationUnlocked({
        ...current,
        updatedAt: nextUpdatedAt,
        lastActivityAt: nextActivityAt
      });
    });
  }

  findConversationByClientRequest(
    userId: number,
    clientRequestId: string
  ): ConversationManifest | undefined {
    if (!PROTOCOL_ID.test(clientRequestId)) throw new Error('CONVERSATION_INPUT_INVALID');
    const row = this.options.database.raw
      .prepare(
        'SELECT * FROM hosted_conversations WHERE user_storage_key=? AND client_request_id=?'
      )
      .get(this.userStorageKey(userId), clientRequestId) as SqlRow | undefined;
    return row === undefined ? undefined : conversationManifest(row);
  }

  requireConversation(userId: number, conversationId: string): ConversationManifest {
    if (!PROTOCOL_ID.test(conversationId)) throw new Error('CONVERSATION_NOT_AUTHORIZED');
    const row = this.options.database.raw
      .prepare('SELECT * FROM hosted_conversations WHERE id=?')
      .get(conversationId) as SqlRow | undefined;
    if (row === undefined || stringColumn(row.user_storage_key) !== this.userStorageKey(userId))
      throw new Error('CONVERSATION_NOT_AUTHORIZED');
    return conversationManifest(row);
  }

  async createConversation(
    manifest: ConversationManifest,
    userId?: number,
    forkSourceId?: string
  ): Promise<ConversationManifest> {
    const parsed = conversationManifestSchema.parse(manifest);
    if (parsed.nodeId !== this.options.nodeId) throw new Error('CONVERSATION_STORAGE_INVALID');
    if (userId !== undefined && (!Number.isSafeInteger(userId) || userId <= 0))
      throw new Error('CONVERSATION_NOT_AUTHORIZED');
    if (parsed.clientRequestId !== undefined) {
      const existing = this.options.database.raw
        .prepare(
          'SELECT * FROM hosted_conversations WHERE user_storage_key=? AND client_request_id=?'
        )
        .get(parsed.userStorageKey, parsed.clientRequestId) as SqlRow | undefined;
      if (existing !== undefined) return conversationManifest(existing);
    }
    const paths = this.activePaths(parsed.userStorageKey, parsed.conversationStorageKey);
    if (this.usesProjectQuota) await this.assertConversationLayout(paths);
    else await this.createConversationLayout(paths);
    await this.writeManifest(paths.manifestPath, parsed);
    const database = this.options.database.raw;
    try {
      const queued = this.commitDirectoryMutation(() => {
        this.insertConversation(parsed);
        let queued = false;
        if (userId !== undefined && parsed.clientRequestId !== undefined) {
          database
            .prepare(
              'INSERT INTO conversation_directory_state(conversation_id,user_id) VALUES (?,?)'
            )
            .run(parsed.id, userId);
          queued = this.appendDirectoryChange(database, parsed.id, parsed.templateId, {
            kind: 'created',
            ...(forkSourceId ? { forkSourceId } : {}),
            clientRequestId: parsed.clientRequestId,
            createdAt: parsed.createdAt,
            templateName: parsed.templateName
          });
        }
        this.adjustVersionReferences([], versionReferences(parsed));
        return queued;
      });
      if (queued) this.notifyDirectoryChangeQueued();
      if (this.usesProjectQuota)
        await rm(join(paths.conversationDirectory, CREATION_MARKER), { force: true }).catch(
          () => undefined
        );
      return parsed;
    } catch (error) {
      await rm(paths.conversationDirectory, { recursive: true, force: true }).catch(
        () => undefined
      );
      if (parsed.clientRequestId !== undefined && isUniqueConstraint(error)) {
        const repeated = this.options.database.raw
          .prepare(
            'SELECT * FROM hosted_conversations WHERE user_storage_key=? AND client_request_id=?'
          )
          .get(parsed.userStorageKey, parsed.clientRequestId) as SqlRow | undefined;
        if (repeated !== undefined) return conversationManifest(repeated);
      }
      throw error;
    }
  }

  async saveConversation(manifest: ConversationManifest): Promise<ConversationManifest> {
    const parsed = conversationManifestSchema.parse(manifest);
    return this.withConversationMutation(parsed.id, () => this.saveConversationUnlocked(parsed));
  }

  async updateConversation(
    conversationId: string,
    update: (current: ConversationManifest) => ConversationManifest
  ): Promise<ConversationManifest> {
    return this.withConversationMutation(conversationId, () => {
      const current = this.requireConversationById(conversationId);
      const next = update(current);
      return next === current ? current : this.saveConversationUnlocked(next);
    });
  }

  async recordTitleCandidate(
    conversationId: string,
    title: string,
    final: boolean
  ): Promise<boolean> {
    return this.withConversationMutation(conversationId, () => {
      const database = this.options.database.raw;
      database.exec('BEGIN IMMEDIATE');
      try {
        const queued = this.insertDirectoryTitleChange(database, conversationId, { title, final });
        database.exec('COMMIT');
        if (queued) this.notifyDirectoryChangeQueued();
        return queued;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    });
  }

  /** The caller owns rollback until its operation commits. No change needs no cleanup. */
  async stageQuota(
    current: ConversationManifest,
    maxBytes: number
  ): Promise<(() => Promise<void>) | undefined> {
    const quota = this.options.projectQuota;
    if (!quota || maxBytes === current.quota.maxBytes) return undefined;
    const { userStorageKey, conversationStorageKey } = current;
    await quota.apply(userStorageKey, conversationStorageKey, maxBytes);
    return () => quota.apply(userStorageKey, conversationStorageKey, current.quota.maxBytes);
  }

  async saveMessageAcceptance(input: {
    readonly conversationId: string;
    readonly modelId: string;
    readonly activityAt: number;
    readonly temporaryTitle?: string;
    readonly templateVersion?: {
      readonly expectedActiveVersionId: string;
      readonly activeVersionId: string;
      readonly maxStorageBytes: number;
      readonly quotaStaged: boolean;
    };
  }): Promise<{
    readonly conversation: ConversationManifest;
  }> {
    if (!Number.isSafeInteger(input.activityAt) || input.activityAt < 0)
      throw new Error('CONVERSATION_INPUT_INVALID');
    return this.withConversationMutation(input.conversationId, async () => {
      const current = this.requireConversationById(input.conversationId);
      if (
        input.templateVersion !== undefined &&
        (current.activeVersionId !== input.templateVersion.expectedActiveVersionId ||
          current.templateDeleted ||
          current.status !== 'ACTIVE')
      )
        throw new Error('CONVERSATION_STATE_INVALID');
      const conversation = await this.saveConversationUnlocked(
        {
          ...current,
          ...(input.templateVersion === undefined
            ? {}
            : {
                activeVersionId: input.templateVersion.activeVersionId,
                quota: {
                  usedBytes: current.quota.usedBytes,
                  maxBytes: input.templateVersion.maxStorageBytes
                }
              }),
          modelId: input.modelId,
          updatedAt: Math.max(current.updatedAt, input.activityAt),
          lastActivityAt: Math.max(current.lastActivityAt, input.activityAt)
        },
        input.temporaryTitle === undefined
          ? undefined
          : { title: input.temporaryTitle, final: false },
        input.templateVersion?.quotaStaged
      );
      return { conversation };
    });
  }

  private async saveConversationUnlocked(
    manifest: ConversationManifest,
    titleChange?: ConversationTitleChange,
    quotaStaged = false
  ): Promise<ConversationManifest> {
    const parsed = conversationManifestSchema.parse(manifest);
    const current = this.requireConversationById(parsed.id);
    const next = conversationManifestSchema.parse({
      ...parsed,
      updatedAt: Math.max(current.updatedAt, parsed.updatedAt),
      lastActivityAt: Math.max(current.lastActivityAt, parsed.lastActivityAt)
    });
    if (
      current.userStorageKey !== next.userStorageKey ||
      current.conversationStorageKey !== next.conversationStorageKey ||
      current.nodeId !== next.nodeId ||
      current.sessionId !== next.sessionId ||
      current.clientRequestId !== next.clientRequestId
    )
      throw new Error('CONVERSATION_STORAGE_INVALID');
    const paths = this.activePaths(next.userStorageKey, next.conversationStorageKey);
    await this.assertConversationLayout(paths);
    const restore = quotaStaged ? undefined : await this.stageQuota(current, next.quota.maxBytes);
    try {
      return await this.commitConversation(paths, current, next, titleChange);
    } catch (error) {
      await restore?.();
      throw error;
    }
  }

  private async commitConversation(
    paths: ConversationPaths,
    current: ConversationManifest,
    next: ConversationManifest,
    titleChange?: ConversationTitleChange
  ): Promise<ConversationManifest> {
    await this.writeManifest(paths.manifestPath, next);
    const database = this.options.database.raw;
    try {
      const queued = this.commitDirectoryMutation(() => {
        this.updateConversationRow(next);
        this.adjustVersionReferences(versionReferences(current), versionReferences(next));
        let queued = false;
        if (current.templateId !== next.templateId)
          queued =
            this.appendDirectoryChange(database, next.id, next.templateId, {
              kind: 'template',
              previousTemplateId: current.templateId,
              templateName: next.templateName
            }) || queued;
        if (next.lastActivityAt > current.lastActivityAt)
          queued =
            this.appendDirectoryChange(database, next.id, next.templateId, {
              kind: 'activity',
              lastActivityAt: next.lastActivityAt
            }) || queued;
        const queuedTitle =
          titleChange === undefined
            ? false
            : this.insertDirectoryTitleChange(database, next.id, titleChange);
        queued = queuedTitle || queued;
        return queued;
      });
      if (queued) this.notifyDirectoryChangeQueued();
      return next;
    } catch (error) {
      await this.writeManifest(paths.manifestPath, current).catch(() => undefined);
      throw error;
    }
  }

  async rewriteManifestFromIndex(conversationId: string): Promise<ConversationManifest> {
    return this.withConversationMutation(conversationId, () =>
      this.rewriteManifestFromIndexUnlocked(conversationId)
    );
  }

  private async rewriteManifestFromIndexUnlocked(
    conversationId: string
  ): Promise<ConversationManifest> {
    const manifest = this.requireConversationById(conversationId);
    const paths = this.activePaths(manifest.userStorageKey, manifest.conversationStorageKey);
    await this.assertConversationLayout(paths);
    await this.writeManifest(paths.manifestPath, manifest);
    return manifest;
  }

  async retainConversationTemplate(
    userId: number,
    conversationId: string,
    updatedAt: number,
    expectedTemplateId?: string
  ): Promise<ConversationManifest> {
    return this.withConversationMutation(conversationId, () =>
      this.retainConversationTemplateUnlocked(userId, conversationId, updatedAt, expectedTemplateId)
    );
  }

  private async retainConversationTemplateUnlocked(
    userId: number,
    conversationId: string,
    updatedAt: number,
    expectedTemplateId?: string
  ): Promise<ConversationManifest> {
    if (!Number.isSafeInteger(updatedAt) || updatedAt < 0)
      throw new Error('CONVERSATION_INPUT_INVALID');
    const current = this.requireConversation(userId, conversationId);
    if (expectedTemplateId !== undefined && current.templateId !== expectedTemplateId)
      throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
    const version = this.options.database.raw
      .prepare('SELECT status FROM conversation_template_versions WHERE id=? AND template_id=?')
      .get(current.activeVersionId, current.templateId) as SqlRow | undefined;
    if (version === undefined || !['AVAILABLE', 'RETAINED'].includes(stringColumn(version.status)))
      throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    if (current.templateDeleted && stringColumn(version.status) === 'RETAINED') return current;
    const next = conversationManifestSchema.parse({
      ...current,
      templateDeleted: true,
      updatedAt: Math.max(current.updatedAt, updatedAt)
    });
    const paths = this.activePaths(next.userStorageKey, next.conversationStorageKey);
    await this.assertConversationLayout(paths);
    await this.writeManifest(paths.manifestPath, next);
    const database = this.options.database.raw;
    database.exec('BEGIN IMMEDIATE');
    try {
      this.updateConversationRow(next);
      this.adjustVersionReferences(versionReferences(current), versionReferences(next));
      const retained = database
        .prepare(
          `UPDATE conversation_template_versions SET status='RETAINED'
           WHERE id=? AND template_id=? AND status IN ('AVAILABLE','RETAINED')`
        )
        .run(current.activeVersionId, current.templateId);
      if (Number(retained.changes) !== 1)
        throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
      database.exec('COMMIT');
      return next;
    } catch (error) {
      database.exec('ROLLBACK');
      await this.writeManifest(paths.manifestPath, current).catch(() => undefined);
      throw error;
    }
  }

  fileProjectionId(
    conversationId: string,
    category: ConversationFileProjection['category'],
    relativePath: string
  ): string {
    return projectionId(this.options.nodeId, conversationId, category, relativePath);
  }

  private fileView(manifest: ConversationManifest, paths: ConversationPaths) {
    let view = this.fileViews.get(manifest.id);
    if (!view) {
      view = new ConversationFileView(
        this.options.nodeId,
        manifest.id,
        paths.filesDirectory,
        this.fileIndexes
      );
      this.fileViews.set(manifest.id, view);
    }
    return view;
  }

  async filePage(userId: number, input: ConversationFilesInput): Promise<ConversationFiles> {
    const { conversationId } = input;
    const key = JSON.stringify([
      userId,
      conversationId,
      input.path,
      input.view,
      input.query,
      input.cursor,
      input.refresh
    ]);
    const pending = this.pendingFilePages.get(conversationId);
    if (pending?.key === key) return pending.request;
    const request = this.withConversationMutation(conversationId, async () => {
      const manifest = this.requireConversation(userId, conversationId);
      const paths = this.activePaths(manifest.userStorageKey, manifest.conversationStorageKey);
      await this.assertConversationLayout(paths);
      const view = this.fileView(manifest, paths);
      // Search only produces names. Start under the admitted view, then release the
      // mutation queue while the pool builds. Invalidation retires in-flight scans.
      if (input.view === 'search') return { page: view.search(input.query!) };
      return { page: await view.page(input) };
    }).then(({ page }) => page);
    this.pendingFilePages.set(conversationId, { key, request });
    try {
      return await request;
    } finally {
      if (this.pendingFilePages.get(conversationId)?.request === request)
        this.pendingFilePages.delete(conversationId);
    }
  }

  // Run settlement retires continuations, not the files referenced by active previews.
  async invalidateFilePages(userId: number, conversationId: string): Promise<void> {
    return this.withConversationMutation(conversationId, () => {
      this.requireConversation(userId, conversationId);
      this.fileViews.get(conversationId)?.invalidate();
    });
  }

  publishedFiles(userId: number, conversationId: string): readonly ConversationFileProjection[] {
    this.requireConversation(userId, conversationId);
    return this.fileViews.get(conversationId)?.publishedFiles().sort(compareFiles) ?? [];
  }

  async requireFile(
    userId: number,
    conversationId: string,
    fileId: string
  ): Promise<ConversationFileProjection> {
    this.requireConversation(userId, conversationId);
    return this.findProjectedFile(conversationId, fileId);
  }

  private findProjectedFile(conversationId: string, fileId: string) {
    const file = this.fileViews.get(conversationId)?.find(fileId);
    if (!file) throw new Error('CONVERSATION_FILE_NOT_FOUND');
    return file;
  }

  filePath(userId: number, file: ConversationFileProjection): string {
    const paths = this.pathsForConversation(userId, file.conversationId);
    return safeRelativePath(paths.filesDirectory, file.relativePath);
  }

  async deleteDirectory(
    userId: number,
    conversationId: string,
    path: string,
    expectedRevision: string,
    deletedAt: number
  ) {
    const staged = await this.withConversationMutation(conversationId, async () => {
      const manifest = this.requireConversation(userId, conversationId);
      const paths = this.activePaths(manifest.userStorageKey, manifest.conversationStorageKey);
      await this.assertConversationLayout(paths);
      const target = safeRelativePath(paths.filesDirectory, path);
      const view = this.fileView(manifest, paths);
      return withPinnedDirectory(dirname(target), async (dir) => {
        const source = join(dir, basename(target));
        const parent = dirname(path);
        // Keep the target open across rename. The parent stamp alone cannot
        // detect another directory swapped in after the revision check.
        return withPinnedDirectory(target, async (pinned) => {
          await view.assertDirectoryRevision(parent === '.' ? '' : parent, dir, expectedRevision);
          // Detach the whole directory in one rename. Cleanup must never revisit the
          // original path: the running Agent can already have recreated it.
          const tombstone = join(paths.temporaryRootDirectory, `.deleted-${randomUUID()}`);
          await rename(source, tombstone);
          try {
            if ((await realpath(pinned).catch(() => undefined)) !== tombstone)
              throw new Error('CONVERSATION_FILE_CONFLICT');
            await this.commitFileChange(manifest, paths, undefined, deletedAt);
          } catch (error) {
            // A writer can recreate the name during the manifest transaction.
            // Do not leave the original in tmp for restart cleanup on a collision.
            await restoreDeletedDirectory(tombstone, source);
            throw error;
          }
          view.forgetDirectory(path);
          return tombstone;
        });
      });
    });
    // Startup also removes unfinished temporary entries. Do not hold the
    // conversation mutation lock while reclaiming a large directory.
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }

  async deleteFile(
    userId: number,
    conversationId: string,
    fileId: string,
    expectedRevision: string,
    deletedAt: number
  ): Promise<readonly ConversationFileProjection[]> {
    if (!Number.isSafeInteger(deletedAt) || deletedAt < 0)
      throw new Error('CONVERSATION_INPUT_INVALID');
    return this.withConversationMutation(conversationId, () =>
      this.deleteFileUnlocked(userId, conversationId, fileId, expectedRevision, deletedAt)
    );
  }

  private async deleteFileUnlocked(
    userId: number,
    conversationId: string,
    fileId: string,
    expectedRevision: string,
    deletedAt: number
  ): Promise<readonly ConversationFileProjection[]> {
    const manifest = this.requireConversation(userId, conversationId);
    // A delete must match a previously published revision, never a fresh self-confirming stat.
    const file = this.findProjectedFile(conversationId, fileId);
    if (file.deleteRevision !== expectedRevision) throw new Error('CONVERSATION_FILE_CONFLICT');
    const paths = this.activePaths(manifest.userStorageKey, manifest.conversationStorageKey);
    await this.assertConversationLayout(paths);
    const path = this.filePath(userId, file);
    return withPinnedDirectory(dirname(path), (dir) =>
      this.deleteProjectedFile(manifest, paths, file, join(dir, basename(path)), deletedAt)
    );
  }

  private async deleteProjectedFile(
    manifest: ConversationManifest,
    paths: ConversationPaths,
    file: ConversationFileProjection,
    source: string,
    deletedAt: number
  ): Promise<readonly ConversationFileProjection[]> {
    const metadata = await lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error('CONVERSATION_FILE_NOT_FOUND');
      throw error;
    });
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1)
      throw new Error('CONVERSATION_FILE_INVALID');
    if (!matchesPublishedFile(file, metadata)) throw new Error('CONVERSATION_FILE_CONFLICT');

    const tombstone = join(paths.temporaryRootDirectory, `.deleted-${randomUUID()}`);
    await rename(source, tombstone).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error('CONVERSATION_FILE_NOT_FOUND');
      throw error;
    });
    try {
      const moved = await lstat(tombstone);
      if (
        !moved.isFile() ||
        moved.isSymbolicLink() ||
        moved.nlink !== 1 ||
        moved.size !== file.size ||
        safeFileTimestamp(moved.mtimeMs) !== file.updatedAt
      )
        throw new Error('CONVERSATION_FILE_CONFLICT');
      // Recheck only the moved name: a concurrent writer can recreate it before commit.
      const view = this.fileView(manifest, paths);
      const replacement = await view.lookupFile(file.relativePath);
      if (replacement) {
        await rm(tombstone, { force: true }).catch(() => undefined);
        await this.commitFileChange(manifest, paths, replacement);
        throw new Error('CONVERSATION_FILE_CONFLICT');
      }
      await this.commitFileChange(manifest, paths, undefined, deletedAt);
      view.forget(file);
      await rm(tombstone, { force: true }).catch(() => undefined);
      return [];
    } catch (error) {
      const sourceState = await lstat(source).catch((sourceError: NodeJS.ErrnoException) => {
        if (sourceError.code === 'ENOENT') return undefined;
        throw sourceError;
      });
      if (sourceState === undefined) {
        await rename(tombstone, source).catch(() => {
          throw new Error('CONVERSATION_STORAGE_INVALID');
        });
      } else {
        await rm(tombstone, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  async registerFile(
    userId: number,
    file: ConversationFileProjection,
    stagingPath: string
  ): Promise<ConversationFileProjection> {
    const input = conversationFileProjectionSchema.parse(file);
    return this.withConversationMutation(input.conversationId, async () => {
      const manifest = this.requireConversation(userId, input.conversationId);
      const paths = this.activePaths(manifest.userStorageKey, manifest.conversationStorageKey);
      // Publish inside the same mutation as registration so no scan sees a partial commit.
      const target = safeRelativePath(paths.filesDirectory, input.relativePath);
      const occupied = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (occupied !== undefined) throw new Error('CONVERSATION_FILE_INVALID');

      await rename(stagingPath, target);
      try {
        return await this.registerFileUnlocked(manifest, input, target);
      } catch (error) {
        await rename(target, stagingPath).catch(() => undefined);
        throw error;
      }
    });
  }

  private async registerFileUnlocked(
    manifest: ConversationManifest,
    input: ConversationFileProjection,
    path: string
  ): Promise<ConversationFileProjection> {
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error('CONVERSATION_FILE_NOT_FOUND');
      throw error;
    });
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.nlink !== 1 ||
      metadata.size !== input.size
    )
      throw new Error('CONVERSATION_FILE_INVALID');
    const modifiedAt = safeFileTimestamp(metadata.mtimeMs);
    const parsed = fileProjection(
      {
        ...input,
        createdAt: Math.min(input.createdAt, modifiedAt),
        updatedAt: modifiedAt
      },
      metadata.ctimeMs
    );
    await this.commitFileChange(
      manifest,
      this.activePaths(manifest.userStorageKey, manifest.conversationStorageKey),
      parsed,
      parsed.updatedAt
    );
    return parsed;
  }

  // Rollback truncates SDK history, not the append-only admission records. Compare
  // their insertion order locally: a run and its steers can share the same timestamp.
  messageFollows(conversationId: string, clientMessageId: string, start: string): boolean {
    return (
      this.options.database.raw
        .prepare(
          `SELECT 1 FROM hosted_conversation_messages m JOIN hosted_conversation_messages anchor
           ON anchor.conversation_id=m.conversation_id AND anchor.client_message_id=?
           WHERE m.conversation_id=? AND m.client_message_id=? AND m.rowid>anchor.rowid`
        )
        .get(start, conversationId, clientMessageId) !== undefined
    );
  }

  findMessage(
    userId: number,
    conversationId: string,
    clientMessageId: string
  ): ConversationMessageRecord | undefined {
    this.requireConversation(userId, conversationId);
    const row = this.options.database.raw
      .prepare(
        `SELECT conversation_id,client_message_id,run_id,user_text_present,status,created_at,updated_at
         FROM hosted_conversation_messages
         WHERE conversation_id=? AND client_message_id=?`
      )
      .get(conversationId, clientMessageId) as SqlRow | undefined;
    return row === undefined ? undefined : conversationMessage(row);
  }

  hasNonEmptyUserMessage(userId: number, conversationId: string): boolean {
    this.requireConversation(userId, conversationId);
    return (
      this.options.database.raw
        .prepare(
          `SELECT 1
           FROM hosted_conversation_messages
           WHERE conversation_id=? AND user_text_present=1
           LIMIT 1`
        )
        .get(conversationId) !== undefined
    );
  }

  createMessage(record: ConversationMessageRecord): ConversationMessageRecord {
    const result = this.options.database.raw
      .prepare(
        `INSERT INTO hosted_conversation_messages
         (conversation_id,client_message_id,run_id,user_text_present,status,created_at,updated_at)
         SELECT ?,?,?,?,?,?,? FROM hosted_conversations WHERE id=?`
      )
      .run(
        record.conversationId,
        record.clientMessageId,
        record.runId,
        record.userTextPresent ? 1 : 0,
        record.status,
        record.createdAt,
        record.updatedAt,
        record.conversationId
      );
    if (Number(result.changes) !== 1) throw new Error('CONVERSATION_NOT_FOUND');
    return record;
  }

  finishMessage(
    conversationId: string,
    clientMessageId: string,
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED',
    updatedAt: number
  ): void {
    this.options.database.raw
      .prepare(
        `UPDATE hosted_conversation_messages
         SET status=?,updated_at=?
         WHERE conversation_id=? AND client_message_id=?`
      )
      .run(status, updatedAt, conversationId, clientMessageId);
  }
  finishRunMessages(
    conversationId: string,
    runId: string,
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED',
    updatedAt: number
  ): void {
    this.options.database.raw
      .prepare(
        `UPDATE hosted_conversation_messages SET status=?,updated_at=? WHERE conversation_id=? AND run_id=?`
      )
      .run(status, updatedAt, conversationId, runId);
  }

  async rebuildConversationIndex(): Promise<readonly ConversationManifest[]> {
    const rebuilt = await this.scanConversationRoot(this.usersDirectory);
    const ids = new Set<string>();
    for (const item of rebuilt) {
      if (ids.has(item.id)) throw new Error('CONVERSATION_STORAGE_INVALID');
      ids.add(item.id);
    }
    // A partial migration must not discard the original conversation records.
    if (this.usesProjectQuota) {
      const rows = this.options.database.raw.prepare('SELECT id FROM hosted_conversations').all();
      if (rows.some((row) => !ids.has(stringColumn(row['id']))))
        throw new Error('CONVERSATION_STORAGE_INVALID');
    }
    this.replaceConversationIndex(rebuilt);
    this.fileIndexes.dispose();
    this.fileViews.clear();
    return rebuilt;
  }

  private async recoverGarbage(): Promise<void> {
    // The SQLite commit is the deletion boundary. A crash after rename but before
    // COMMIT leaves the only live copy in garbage; restore it before rebuilding.
    const lookup = this.options.database.raw.prepare(
      'SELECT user_storage_key FROM hosted_conversations WHERE conversation_storage_key=?'
    );
    for (const entry of await sortedEntries(this.garbageDirectory)) {
      const staged = join(this.garbageDirectory, entry.name);
      const key = /^(conversation_[\w-]{43})-[\da-f-]{36}$/u.exec(entry.name)?.[1];
      const row = key && lookup.get(key);
      if (!key || !row) {
        await rm(staged, { recursive: true, force: true });
        continue;
      }
      const live = this.conversationDirectory(stringColumn(row['user_storage_key']), key);
      if (!entry.isDirectory() || (await realpath(dirname(live))) !== dirname(live))
        throw new Error('CONVERSATION_STORAGE_INVALID');
      await rename(staged, live);
    }
  }

  private async discardInterruptedCreation(
    paths: ConversationPaths,
    user: string,
    key: string
  ): Promise<boolean> {
    const marker = join(paths.conversationDirectory, CREATION_MARKER);
    const pending = await lstat(marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!pending) return false;
    if (!pending.isFile()) throw new Error('CONVERSATION_STORAGE_INVALID');
    const committed = this.options.database.raw
      .prepare(
        'SELECT 1 FROM hosted_conversations WHERE user_storage_key=? AND conversation_storage_key=?'
      )
      .get(user, key);
    // A published manifest can rebuild a lost SQLite row. Only discard a draft
    // when neither source gives evidence of an existing conversation.
    if (
      committed ||
      (await lstat(paths.manifestPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }))
    ) {
      await rm(marker);
      return false;
    }
    // Move first so another interruption during recursive cleanup is recoverable.
    const abandoned = join(this.garbageDirectory, `creating-${randomUUID()}`);
    await rename(paths.conversationDirectory, abandoned);
    await rm(abandoned, { recursive: true, force: true });
    return true;
  }

  private async scanConversationRoot(
    rootDirectory: string
  ): Promise<readonly ConversationManifest[]> {
    const rebuilt: ConversationManifest[] = [];
    const root = await realpath(rootDirectory);
    for (const user of await sortedEntries(rootDirectory)) {
      if (user.isSymbolicLink() || !user.isDirectory() || !STORAGE_KEY.test(user.name))
        throw new Error('CONVERSATION_STORAGE_INVALID');
      const sessionsDirectory = join(rootDirectory, user.name, 'sessions');
      const sessionsInfo = await lstat(sessionsDirectory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (sessionsInfo === undefined) continue;
      if (!sessionsInfo.isDirectory() || sessionsInfo.isSymbolicLink())
        throw new Error('CONVERSATION_STORAGE_INVALID');
      const actualSessions = await realpath(sessionsDirectory);
      if (!within(root, actualSessions)) throw new Error('CONVERSATION_STORAGE_INVALID');
      for (const conversation of await sortedEntries(sessionsDirectory)) {
        if (
          conversation.isSymbolicLink() ||
          !conversation.isDirectory() ||
          !STORAGE_KEY.test(conversation.name)
        )
          throw new Error('CONVERSATION_STORAGE_INVALID');
        const directory = join(sessionsDirectory, conversation.name);
        const actual = await realpath(directory);
        if (!within(actualSessions, actual)) throw new Error('CONVERSATION_STORAGE_INVALID');
        const paths = conversationPaths(directory);
        if (await this.discardInterruptedCreation(paths, user.name, conversation.name)) continue;
        let manifest: ConversationManifest;
        let removedDirectoryFields = false;
        try {
          const stored: unknown = JSON.parse(await readFile(paths.manifestPath, 'utf8'));
          if (typeof stored !== 'object' || stored === null || Array.isArray(stored))
            throw new Error('invalid manifest');
          const fields = stored as Record<string, unknown>;
          const {
            title: _title,
            titleSource: _titleSource,
            pinnedAt: _pinnedAt,
            ...runtimeManifest
          } = fields;
          removedDirectoryFields =
            Object.hasOwn(fields, 'title') ||
            Object.hasOwn(fields, 'titleSource') ||
            Object.hasOwn(fields, 'pinnedAt');
          manifest = conversationManifestSchema.parse(runtimeManifest);
        } catch {
          throw new Error('CONVERSATION_STORAGE_INVALID');
        }
        if (
          manifest.nodeId !== this.options.nodeId ||
          manifest.userStorageKey !== user.name ||
          manifest.conversationStorageKey !== conversation.name
        )
          throw new Error('CONVERSATION_STORAGE_INVALID');
        await this.assertConversationLayout(paths, true);
        await this.options.projectQuota?.apply(
          user.name,
          conversation.name,
          manifest.quota.maxBytes
        );
        await this.cleanupRestartTransients(paths, manifest.id);
        // Legacy manifests carry a logical byte count. Never enumerate files to maintain it.
        const next =
          manifest.quota.usedBytes === 0
            ? manifest
            : { ...manifest, quota: { ...manifest.quota, usedBytes: 0 } };
        if (removedDirectoryFields || next !== manifest)
          await this.writeManifest(paths.manifestPath, next);
        rebuilt.push(next);
      }
    }
    return rebuilt;
  }

  private async cleanupRestartTransients(
    paths: ConversationPaths,
    conversationId: string
  ): Promise<void> {
    for (const entry of await sortedEntries(paths.temporaryRootDirectory))
      await rm(join(paths.temporaryRootDirectory, entry.name), { recursive: true, force: true });
    const pending = this.options.database.raw
      .prepare('SELECT protected_names FROM conversation_inbox_recovery WHERE conversation_id=?')
      .get(conversationId);
    if (!pending) return;
    const protectedNames = new Set<string>(JSON.parse(stringColumn(pending['protected_names'])));
    for (const entry of await sortedEntries(paths.filesDirectory)) {
      if (!/^\.[A-Za-z0-9][A-Za-z0-9._:-]{0,159}\.upload$/u.test(entry.name)) continue;
      if (!entry.isFile() || protectedNames.has(entry.name)) continue;
      await rm(join(paths.filesDirectory, entry.name), { force: true });
    }
  }

  private async commitFileChange(
    manifest: ConversationManifest,
    paths: ConversationPaths,
    file: ConversationFileProjection | undefined,
    activityAt = 0
  ): Promise<void> {
    const latestFileAt = file?.updatedAt ?? 0;
    const next = conversationManifestSchema.parse({
      ...manifest,
      updatedAt: Math.max(manifest.updatedAt, latestFileAt, activityAt),
      lastActivityAt: Math.max(manifest.lastActivityAt, latestFileAt, activityAt)
    });
    await this.writeManifest(paths.manifestPath, next);
    const database = this.options.database.raw;
    try {
      const queued = this.commitDirectoryMutation(() => {
        let queued = false;
        this.updateConversationRow(next);
        if (next.lastActivityAt > manifest.lastActivityAt)
          queued = this.appendDirectoryChange(database, manifest.id, next.templateId, {
            kind: 'activity',
            lastActivityAt: next.lastActivityAt
          });
        return queued;
      });
      const view = this.fileView(manifest, paths);
      view.invalidate();
      if (file) view.publish(file);
      if (queued) this.notifyDirectoryChangeQueued();
    } catch (error) {
      await this.writeManifest(paths.manifestPath, manifest).catch(() => undefined);
      throw error;
    }
  }

  private requireConversationById(conversationId: string): ConversationManifest {
    const row = this.options.database.raw
      .prepare('SELECT * FROM hosted_conversations WHERE id=?')
      .get(conversationId) as SqlRow | undefined;
    if (row === undefined) throw new Error('CONVERSATION_NOT_FOUND');
    return conversationManifest(row);
  }

  private activePaths(userStorageKey: string, conversationStorageKey: string): ConversationPaths {
    return conversationPaths(this.conversationDirectory(userStorageKey, conversationStorageKey));
  }

  private async ensureTemporaryRoot(root: string) {
    await this.ensureTemporaryNodeDirectory();
    await this.ensureDirectory(dirname(root), this.temporaryNodeDirectory);
    await this.ensureDirectory(root, dirname(root));
  }

  private async removeTemporaryDirectory(conversation: ConversationManifest): Promise<void> {
    try {
      const directory = this.scratchPaths(conversation).root;
      await this.ensureTemporaryRoot(directory);
      await rm(directory, { recursive: true, force: true });
    } catch {
      // Host temporary storage is best-effort and may already be unavailable.
    }
  }

  private async ensureTemporaryNodeDirectory(): Promise<void> {
    await mkdir(this.temporaryRootDirectory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(this.temporaryRootDirectory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error('CONVERSATION_STORAGE_INVALID');
    const actualRoot = await realpath(this.temporaryRootDirectory);
    if (actualRoot !== this.temporaryRootDirectory) throw new Error('CONVERSATION_STORAGE_INVALID');
    await this.ensureDirectory(this.temporaryNodeDirectory, this.temporaryRootDirectory);
  }

  private async ensureConversationParent(paths: ConversationPaths): Promise<void> {
    const userDirectory = dirname(dirname(paths.conversationDirectory));
    const sessionsDirectory = dirname(paths.conversationDirectory);
    await this.ensureDirectory(userDirectory, this.usersDirectory);
    await this.ensureDirectory(sessionsDirectory, userDirectory);
  }

  private async createConversationLayout(paths: ConversationPaths): Promise<void> {
    if (!this.usesProjectQuota) {
      await this.ensureConversationParent(paths);
      await this.ensureDirectory(paths.conversationDirectory, dirname(paths.conversationDirectory));
    }
    for (const directory of [
      paths.manifestDirectory,
      paths.homeDirectory,
      paths.dataDirectory,
      paths.sandboxHomeDirectory,
      paths.filesDirectory,
      paths.temporaryRootDirectory,
      paths.runtimeDirectory,
      paths.templateBindingDirectory
    ])
      await this.ensureDirectory(directory, paths.conversationDirectory);
  }

  private async assertConversationLayout(
    paths: ConversationPaths,
    upgrading = false
  ): Promise<void> {
    const metadata = await lstat(paths.conversationDirectory).catch(() => {
      throw new Error('CONVERSATION_STORAGE_INVALID');
    });
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error('CONVERSATION_STORAGE_INVALID');
    const root = await realpath(paths.conversationDirectory);
    if (root !== resolve(paths.conversationDirectory))
      throw new Error('CONVERSATION_STORAGE_INVALID');
    for (const directory of [
      paths.manifestDirectory,
      paths.homeDirectory,
      paths.dataDirectory,
      paths.sandboxHomeDirectory,
      paths.filesDirectory,
      paths.temporaryRootDirectory,
      paths.runtimeDirectory,
      paths.templateBindingDirectory
    ]) {
      if (upgrading && directory === paths.sandboxHomeDirectory) {
        await this.ensureDirectory(directory, root);
        continue;
      }
      if (upgrading && directory === paths.filesDirectory)
        await upgradeConversationFiles(paths.dataDirectory, paths.filesDirectory);
      const directoryMetadata = await lstat(directory).catch(() => {
        throw new Error('CONVERSATION_STORAGE_INVALID');
      });
      if (!directoryMetadata.isDirectory() || directoryMetadata.isSymbolicLink())
        throw new Error('CONVERSATION_STORAGE_INVALID');
      const actual = await realpath(directory);
      if (!within(root, actual)) throw new Error('CONVERSATION_STORAGE_INVALID');
    }
  }

  private async ensureDirectory(path: string, root: string): Promise<void> {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const metadata = await lstat(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error('CONVERSATION_STORAGE_INVALID');
    const actual = await realpath(path);
    const actualRoot = await realpath(root);
    if (actual !== actualRoot && !within(actualRoot, actual))
      throw new Error('CONVERSATION_STORAGE_INVALID');
  }

  private async withConversationMutation<T>(
    conversationId: string,
    operation: () => Promise<T> | T
  ): Promise<T> {
    // Never join an earlier page read across a queued mutation.
    this.pendingFilePages.delete(conversationId);
    const previous = this.conversationMutations.get(conversationId) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    this.conversationMutations.set(conversationId, settled);
    try {
      return await result;
    } finally {
      if (this.conversationMutations.get(conversationId) === settled)
        this.conversationMutations.delete(conversationId);
    }
  }

  private async writeManifest(manifestPath: string, manifest: ConversationManifest): Promise<void> {
    const parsed = conversationManifestSchema.parse(manifest);
    const temporaryPath = join(dirname(manifestPath), `.conversation-${randomUUID()}.tmp`);
    await writeFile(temporaryPath, `${JSON.stringify(parsed)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      await rename(temporaryPath, manifestPath);
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private appendDirectoryChange(
    database: NodeDatabase['raw'],
    conversationId: string,
    templateId: string,
    details: ConversationDirectoryChangeDetails
  ): boolean {
    const state = database
      .prepare(
        'SELECT user_id,version,memory_version,deleted FROM conversation_directory_state WHERE conversation_id=?'
      )
      .get(conversationId) as SqlRow | undefined;
    if (state === undefined || booleanColumn(state.deleted)) return false;
    const memory = details.kind === 'memory';
    const version = numberColumn(memory ? state.memory_version : state.version) + 1;
    const change = outboxEntry.parse({
      ...details,
      conversationId,
      version,
      userId: numberColumn(state.user_id),
      templateId
    });
    const updated = memory
      ? database
          .prepare(
            'UPDATE conversation_directory_state SET memory_version=? WHERE conversation_id=? AND memory_version=? AND deleted=0'
          )
          .run(version, conversationId, version - 1)
      : database
          .prepare(
            `UPDATE conversation_directory_state
         SET version=?,deleted=? WHERE conversation_id=? AND version=? AND deleted=0`
          )
          .run(version, details.kind === 'deleted' ? 1 : 0, conversationId, version - 1);
    if (Number(updated.changes) !== 1) throw new Error('CONVERSATION_STORAGE_INVALID');
    database
      .prepare(
        `INSERT INTO conversation_directory_changes(conversation_id,version,channel,change_json)
         VALUES (?,?,?,?)`
      )
      .run(conversationId, version, memory ? 'memory' : 'directory', JSON.stringify(change));
    return true;
  }

  private insertDirectoryTitleChange(
    database: NodeDatabase['raw'],
    conversationId: string,
    change: ConversationTitleChange
  ): boolean {
    const row = database
      .prepare('SELECT template_id FROM hosted_conversations WHERE id=?')
      .get(conversationId) as SqlRow | undefined;
    if (row === undefined) return false;
    return this.appendDirectoryChange(database, conversationId, stringColumn(row.template_id), {
      kind: 'title',
      title: change.title,
      final: change.final
    });
  }

  // The caller compensates prior filesystem changes, including when BEGIN fails.
  // Roll back only transactions that this operation actually opened.
  private commitDirectoryMutation(mutate: () => boolean): boolean {
    const db = this.options.database.raw;
    db.exec('BEGIN IMMEDIATE');
    try {
      const queued = mutate();
      db.exec('COMMIT');
      return queued;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  private notifyDirectoryChangeQueued(): void {
    try {
      this.options.onDirectoryChangeQueued?.();
    } catch {
      // The committed outbox is retried when the control connection becomes ready.
    }
  }

  private insertConversation(manifest: ConversationManifest): void {
    this.assertConversationVersion(manifest);
    this.options.database.raw
      .prepare(
        `INSERT INTO hosted_conversations
         (id,user_storage_key,conversation_storage_key,client_request_id,node_id,session_id,
          template_id,template_name,active_version_id,status,model_id,
          template_deleted,used_bytes,max_bytes,created_at,updated_at,
          last_activity_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        manifest.id,
        manifest.userStorageKey,
        manifest.conversationStorageKey,
        manifest.clientRequestId ?? null,
        manifest.nodeId,
        manifest.sessionId,
        manifest.templateId,
        manifest.templateName,
        manifest.activeVersionId,
        manifest.status,
        manifest.modelId,
        manifest.templateDeleted ? 1 : 0,
        manifest.quota.usedBytes,
        manifest.quota.maxBytes,
        manifest.createdAt,
        manifest.updatedAt,
        manifest.lastActivityAt
      );
  }

  private updateConversationRow(manifest: ConversationManifest): void {
    this.assertConversationVersion(manifest);
    const result = this.options.database.raw
      .prepare(
        `UPDATE hosted_conversations
         SET template_id=?,template_name=?,active_version_id=?,status=?,model_id=?,template_deleted=?,
             used_bytes=?,max_bytes=?,updated_at=?,last_activity_at=?
         WHERE id=? AND user_storage_key=? AND conversation_storage_key=? AND node_id=? AND session_id=?`
      )
      .run(
        manifest.templateId,
        manifest.templateName,
        manifest.activeVersionId,
        manifest.status,
        manifest.modelId,
        manifest.templateDeleted ? 1 : 0,
        manifest.quota.usedBytes,
        manifest.quota.maxBytes,
        manifest.updatedAt,
        manifest.lastActivityAt,
        manifest.id,
        manifest.userStorageKey,
        manifest.conversationStorageKey,
        manifest.nodeId,
        manifest.sessionId
      );
    if (Number(result.changes) !== 1) throw new Error('CONVERSATION_STORAGE_INVALID');
  }

  private assertConversationVersion(manifest: ConversationManifest): void {
    if (
      this.options.database.raw
        .prepare('SELECT 1 FROM conversation_template_versions WHERE id=? AND template_id=?')
        .get(manifest.activeVersionId, manifest.templateId) === undefined
    )
      throw Object.assign(new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED'), {
        publicDetails: 'The active template version does not exist or belongs to another template.'
      });
  }

  private adjustVersionReferences(previous: readonly string[], next: readonly string[]): void {
    const counts = new Map<string, number>();
    for (const id of previous) counts.set(id, (counts.get(id) ?? 0) - 1);
    for (const id of next) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const [id, delta] of counts) {
      if (delta === 0) continue;
      const result =
        delta > 0
          ? this.options.database.raw
              .prepare(
                'UPDATE conversation_template_versions SET reference_count=reference_count+? WHERE id=?'
              )
              .run(delta, id)
          : this.options.database.raw
              .prepare(
                `UPDATE conversation_template_versions
                 SET reference_count=reference_count+?
                 WHERE id=? AND reference_count>=?`
              )
              .run(delta, id, -delta);
      if (Number(result.changes) !== 1) throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    }
  }

  private replaceConversationIndex(rebuilt: readonly ConversationManifest[]): void {
    const database = this.options.database.raw;
    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare('DELETE FROM conversation_inbox_recovery').run();
      if (rebuilt.length === 0) {
        database.prepare('DELETE FROM hosted_conversation_messages').run();
        database.prepare('DELETE FROM hosted_conversations').run();
      } else {
        const placeholders = rebuilt.map(() => '?').join(',');
        const ids = rebuilt.map((item) => item.id);
        database
          .prepare(
            `DELETE FROM hosted_conversation_messages
             WHERE conversation_id NOT IN (${placeholders})`
          )
          .run(...ids);
        database
          .prepare(`DELETE FROM hosted_conversations WHERE id NOT IN (${placeholders})`)
          .run(...ids);
      }
      database.prepare('UPDATE conversation_template_versions SET reference_count=0').run();
      const upsert = database.prepare(
        `INSERT INTO hosted_conversations
         (id,user_storage_key,conversation_storage_key,client_request_id,node_id,session_id,template_id,template_name,
          active_version_id,status,model_id,template_deleted,
          used_bytes,max_bytes,created_at,updated_at,last_activity_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
          user_storage_key=excluded.user_storage_key,
          conversation_storage_key=excluded.conversation_storage_key,
          client_request_id=excluded.client_request_id,
          node_id=excluded.node_id,
          session_id=excluded.session_id,
          template_id=excluded.template_id,
          template_name=excluded.template_name,
          active_version_id=excluded.active_version_id,
          status=excluded.status,
          model_id=excluded.model_id,
          template_deleted=excluded.template_deleted,
          used_bytes=excluded.used_bytes,
          max_bytes=excluded.max_bytes,
          created_at=excluded.created_at,
          updated_at=excluded.updated_at,
          last_activity_at=excluded.last_activity_at`
      );

      const addReference = database.prepare(
        'UPDATE conversation_template_versions SET reference_count=reference_count+1 WHERE id=?'
      );
      for (const manifest of rebuilt) {
        this.assertConversationVersion(manifest);
        upsert.run(
          manifest.id,
          manifest.userStorageKey,
          manifest.conversationStorageKey,
          manifest.clientRequestId ?? null,
          manifest.nodeId,
          manifest.sessionId,
          manifest.templateId,
          manifest.templateName,
          manifest.activeVersionId,
          manifest.status,
          manifest.modelId,
          manifest.templateDeleted ? 1 : 0,
          manifest.quota.usedBytes,
          manifest.quota.maxBytes,
          manifest.createdAt,
          manifest.updatedAt,
          manifest.lastActivityAt
        );

        if (Number(addReference.run(manifest.activeVersionId).changes) !== 1)
          throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
      }
      database
        .prepare(
          `UPDATE hosted_conversation_messages
           SET status='INTERRUPTED',updated_at=? WHERE status='RUNNING'`
        )
        .run(Date.now());
      assertNodeRelations(database);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }
}

async function directorySize(path: string): Promise<number> {
  const metadata = await lstat(path);
  if (metadata.isFile() || metadata.isSymbolicLink()) {
    if (!Number.isSafeInteger(metadata.size) || metadata.size < 0)
      throw new Error('CONVERSATION_STORAGE_INVALID');
    return metadata.size;
  }
  if (!metadata.isDirectory()) throw new Error('CONVERSATION_STORAGE_INVALID');
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    // IPC endpoints have no stored payload and may disappear before a second lookup.
    if (entry.isSocket() || entry.isFIFO()) continue;
    total += await directorySize(join(path, entry.name));
    if (!Number.isSafeInteger(total)) throw new Error('CONVERSATION_STORAGE_INVALID');
  }
  return total;
}

async function sortedEntries(directory: string) {
  return (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name, 'en-US')
  );
}

function conversationPaths(conversationDirectory: string): ConversationPaths {
  const manifestDirectory = join(conversationDirectory, 'manifest');
  const dataDirectory = join(conversationDirectory, 'data');
  const runtimeDirectory = join(conversationDirectory, 'runtime');
  return {
    conversationDirectory,
    manifestDirectory,
    manifestPath: join(manifestDirectory, 'conversation.json'),
    homeDirectory: join(conversationDirectory, 'home'),
    dataDirectory,
    sandboxHomeDirectory: join(dataDirectory, 'sandbox-home'),
    filesDirectory: join(dataDirectory, 'files'),
    temporaryRootDirectory: join(dataDirectory, 'tmp'),
    runtimeDirectory,
    templateBindingDirectory: join(runtimeDirectory, 'template-binding')
  };
}

function childPath(parent: string, key: string): string {
  if (!STORAGE_KEY.test(key)) throw new Error('CONVERSATION_STORAGE_INVALID');
  const candidate = resolve(parent, key);
  if (!within(parent, candidate)) throw new Error('CONVERSATION_STORAGE_INVALID');
  return candidate;
}

function opaqueStorageKey(prefix: string, domain: string, value: string): string {
  return `${prefix}_${createHash('sha256').update(`${domain}\0${value}`).digest('base64url')}`;
}

async function restoreDeletedDirectory(staged: string, source: string) {
  const occupied = await lstat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw new Error('CONVERSATION_STORAGE_INVALID');
    return undefined;
  });
  if (!occupied) {
    try {
      await rename(staged, source);
      return;
    } catch (error) {
      // The destination may have appeared since lstat.
      if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw new Error('CONVERSATION_STORAGE_INVALID');
    }
  }
  await rename(staged, join(dirname(source), 'recovered-' + randomUUID())).catch(() => {
    throw new Error('CONVERSATION_STORAGE_INVALID');
  });
}

function safeRelativePath(root: string, relativePath: string): string {
  if (
    relativePath.length === 0 ||
    relativePath.startsWith('/') ||
    relativePath.includes('\\') ||
    relativePath
      .split('/')
      .some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  )
    throw new Error('CONVERSATION_FILE_INVALID');
  const candidate = resolve(root, ...relativePath.split('/'));
  if (!within(root, candidate)) throw new Error('CONVERSATION_FILE_INVALID');
  return candidate;
}

function within(parent: string, candidate: string): boolean {
  const relation = relative(parent, candidate);
  return relation.length > 0 && relation !== '..' && !relation.startsWith(`..${sep}`);
}

type SqlRow = Record<string, unknown>;

function conversationManifest(row: SqlRow): ConversationManifest {
  const clientRequestId = nullableStringColumn(row.client_request_id);
  const parsed = conversationManifestSchema.safeParse({
    id: row.id,
    nodeId: row.node_id,
    sessionId: row.session_id,
    templateId: row.template_id,
    templateName: row.template_name,
    activeVersionId: row.active_version_id,
    status: row.status,
    modelId: row.model_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
    userStorageKey: row.user_storage_key,
    conversationStorageKey: row.conversation_storage_key,
    ...(clientRequestId === null ? {} : { clientRequestId }),
    templateDeleted: booleanColumn(row.template_deleted),
    quota: {
      usedBytes: row.used_bytes,
      maxBytes: row.max_bytes
    }
  });
  if (!parsed.success) throw new Error('CONVERSATION_STORAGE_INVALID');
  return parsed.data;
}

function conversationMessage(row: SqlRow): ConversationMessageRecord {
  const status = stringColumn(row.status);
  if (
    status !== 'RUNNING' &&
    status !== 'SUCCEEDED' &&
    status !== 'FAILED' &&
    status !== 'INTERRUPTED'
  )
    throw new Error('CONVERSATION_STORAGE_INVALID');
  return {
    conversationId: stringColumn(row.conversation_id),
    clientMessageId: stringColumn(row.client_message_id),
    runId: stringColumn(row.run_id),
    userTextPresent: booleanColumn(row.user_text_present),
    status,
    createdAt: numberColumn(row.created_at),
    updatedAt: numberColumn(row.updated_at)
  };
}

function versionReferences(manifest: ConversationManifest): readonly string[] {
  return [manifest.activeVersionId];
}

function nullableStringColumn(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return stringColumn(value);
}

function booleanColumn(value: unknown): boolean {
  if (value === 0) return false;
  if (value === 1) return true;
  throw new Error('CONVERSATION_STORAGE_INVALID');
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('SQLITE_CONSTRAINT_UNIQUE')
  );
}

function stringColumn(value: unknown): string {
  if (typeof value !== 'string') throw new Error('CONVERSATION_STORAGE_INVALID');
  return value;
}

function numberColumn(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('CONVERSATION_STORAGE_INVALID');
  return value;
}

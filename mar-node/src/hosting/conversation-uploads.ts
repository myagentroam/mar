import { assertRegularFile, withPinnedDirectory } from './conversation-file-identity.js';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, utimes, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  conversationUploadControlInputSchema,
  conversationUploadCreateInputSchema,
  conversationUploadPreflightInputSchema,
  conversationUploadPreflightResultSchema,
  conversationUploadSchema,
  type ConversationFileProjection,
  type ConversationTemplateDraft,
  type ConversationManifest
} from '@myagentroam/protocol';
import type { NodeStream } from '@myagentroam/protocol/node-stream';
import { receiveFileUpload } from '../connection/file-upload-stream.js';
import type { ConversationStore } from './conversation-store.js';

const MAX_UPLOAD_NAME_BYTES = 255;
const UPLOAD_IDLE_MS = 60 * 60_000;

interface UploadRequest {
  readonly data: unknown;
  readonly userId: number;
}
interface UploadOptions {
  readonly store: ConversationStore;
  readonly request: (raw: unknown) => UploadRequest;
  readonly requireWritableConversation: (userId: number, id: string) => ConversationManifest;
  readonly withExpiryLease: (
    conversationId: string,
    uploadId: string,
    stillDue: () => boolean,
    remove: () => Promise<void>
  ) => Promise<void>;
  readonly loadTemplateVersion: (
    versionId: string,
    templateId: string
  ) => Promise<{ readonly draft: Pick<ConversationTemplateDraft, 'quotas'> }>;
  readonly publish: (conversationId: string, payload: unknown) => boolean;
}
interface ActiveUpload {
  readonly uploadId: string;
  readonly conversationId: string;
  readonly userId: number;
  readonly requestKey: string;
  readonly attachment: boolean;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly temporaryPath: string;
  receivedBytes: number;
  status: 'UPLOADING' | 'COMPLETED' | 'CANCELLED';
  idleTimer?: NodeJS.Timeout;
  file?: ConversationFileProjection;
  attachmentPath?: string;
}

/** Owns Hosted upload admission, idle expiry, name reservations and temporary files. */
export class ConversationUploads {
  private readonly uploads = new Map<string, ActiveUpload>();
  private readonly uploadsByRequest = new Map<string, string>();
  private readonly pendingUploadCreates = new Map<string, Promise<unknown>>();
  private readonly uploadNameReservations = new Map<string, Set<string>>();
  constructor(
    private readonly options: UploadOptions,
    private readonly now: () => number,
    private readonly id: () => string
  ) {}

  busy(conversationId: string): boolean {
    return [...this.uploads.values()].some(
      (upload) => upload.conversationId === conversationId && upload.status === 'UPLOADING'
    );
  }
  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.uploads.values()].map(async (upload) => {
        if (upload.status === 'UPLOADING') {
          clearTimeout(upload.idleTimer);
          upload.status = 'CANCELLED';
          await rm(upload.temporaryPath, { force: true });
        }
      })
    );
    this.uploads.clear();
    this.uploadsByRequest.clear();
    this.uploadNameReservations.clear();
  }
  async preflightUpload(raw: unknown): Promise<unknown> {
    const payload = this.options.request(raw);
    const input = conversationUploadPreflightInputSchema.parse(payload.data);
    const conversation = this.options.requireWritableConversation(
      payload.userId,
      input.conversationId
    );
    const version = await this.options.loadTemplateVersion(
      conversation.activeVersionId,
      conversation.templateId
    );
    const files = input.files.map((file) => ({
      name: file.name,
      status: uploadPreflightStatus(file, version.draft.quotas.maxUploadBytes)
    }));
    return conversationUploadPreflightResultSchema.parse({ files });
  }

  async createUpload(raw: unknown): Promise<unknown> {
    const payload = this.options.request(raw);
    const input = conversationUploadCreateInputSchema.parse(payload.data);
    const conversation = this.options.requireWritableConversation(
      payload.userId,
      input.conversationId
    );
    const requestKey = `${input.purpose ?? 'CONVERSATION_FILE'}:${payload.userId}\0${conversation.id}\0${input.clientRequestId}`;
    const existingId = this.uploadsByRequest.get(requestKey);
    if (existingId !== undefined) {
      const existing = this.uploads.get(existingId);
      if (existing !== undefined)
        return { upload: conversationUploadSchema.parse(uploadProjection(existing)) };
    }
    const pending = this.pendingUploadCreates.get(requestKey);
    if (pending !== undefined) return pending;
    const operation = this.createUploadForRequest(payload, input, conversation, requestKey);
    this.pendingUploadCreates.set(requestKey, operation);
    void operation
      .finally(() => {
        if (this.pendingUploadCreates.get(requestKey) === operation)
          this.pendingUploadCreates.delete(requestKey);
      })
      .catch(() => undefined);
    return operation;
  }

  private async createUploadForRequest(
    payload: UploadRequest,
    input: ReturnType<typeof conversationUploadCreateInputSchema.parse>,
    conversation: ConversationManifest,
    requestKey: string
  ): Promise<unknown> {
    const version = await this.options.loadTemplateVersion(
      conversation.activeVersionId,
      conversation.templateId
    );
    const paths = this.options.store.pathsForConversation(payload.userId, conversation.id);
    const attachment = input.purpose === 'MESSAGE_ATTACHMENT';
    const status = uploadPreflightStatus(input, version.draft.quotas.maxUploadBytes);
    if (status === 'TOO_LARGE') throw new Error('CONVERSATION_QUOTA_EXCEEDED');
    if (status !== 'READY') throw new Error('CONVERSATION_FILE_INVALID');
    const uploadId = this.id();
    // Keep incomplete bodies outside every writable sandbox mount, on the target filesystem.
    const staging = attachment
      ? (await this.options.store.prepareScratch(conversation)).root
      : paths.temporaryRootDirectory;
    const temporaryPath = join(staging, `.${uploadId}.upload`);
    const name = attachment
      ? canonicalUploadName(input.name) === 'agents.md'
        ? 'AGENTS (1).md'
        : input.name
      : await this.allocateUploadName(paths.filesDirectory, conversation.id, input.name);
    try {
      const handle = await open(temporaryPath, 'wx', 0o600);
      await handle.close();
    } catch (error) {
      if (!attachment) this.releaseUploadName(conversation.id, name);
      uploadFailure(error);
    }
    const upload: ActiveUpload = {
      uploadId,
      conversationId: conversation.id,
      userId: payload.userId,
      requestKey,
      attachment,
      name,
      mimeType: input.mimeType,
      size: input.size,
      temporaryPath,
      receivedBytes: 0,
      status: 'UPLOADING'
    };
    this.uploads.set(uploadId, upload);
    this.uploadsByRequest.set(requestKey, uploadId);
    this.scheduleExpiry(upload);
    return { upload: conversationUploadSchema.parse(uploadProjection(upload)) };
  }

  /** Only a body writer renews staging. Status reads and unused stream grants do not. */
  private scheduleExpiry(upload: ActiveUpload): void {
    clearTimeout(upload.idleTimer);
    const timer = setTimeout(() => {
      const { conversationId, uploadId } = upload;
      // The writer may have renewed, committed or cancelled staging while expiry waited.
      const stillDue = () => upload.idleTimer === timer && upload.status === 'UPLOADING';
      void this.options
        .withExpiryLease(conversationId, uploadId, stillDue, async () => {
          await rm(upload.temporaryPath, { force: true });
          this.uploads.delete(uploadId);
          this.uploadsByRequest.delete(upload.requestKey);
          if (!upload.attachment) this.releaseUploadName(conversationId, upload.name);
        })
        .catch(() => {
          if (stillDue()) this.scheduleExpiry(upload);
        });
    }, UPLOAD_IDLE_MS);
    upload.idleTimer = timer.unref();
  }

  /** Runs under the Hosted per-upload writer lease. FIN accepts the body, not the file. */
  async receiveUpload(raw: unknown, stream: NodeStream, signal: AbortSignal): Promise<void> {
    const payload = this.options.request(raw);
    const input = conversationUploadControlInputSchema.parse(payload.data);
    const upload = this.requireUpload(payload.userId, input.conversationId, input.uploadId);
    if (upload.status !== 'UPLOADING') throw new Error('CONVERSATION_UPLOAD_STATE_INVALID');
    signal.throwIfAborted();
    await assertUploadTemporaryFile(upload.temporaryPath, upload.receivedBytes);
    const handle = await open(upload.temporaryPath, 'r+');
    clearTimeout(upload.idleTimer);
    try {
      await receiveFileUpload(
        stream,
        {
          offset: upload.receivedBytes,
          write: (bytes) => this.appendUpload(upload, handle, bytes)
        },
        upload.size,
        signal
      );
    } finally {
      this.scheduleExpiry(upload);
      await handle.close();
    }
  }

  private async appendUpload(upload: ActiveUpload, handle: FileHandle, bytes: Uint8Array) {
    for (let written = 0; written < bytes.byteLength;) {
      const { bytesWritten } = await handle
        .write(bytes, written, bytes.byteLength - written, upload.receivedBytes)
        .catch(uploadFailure);
      if (bytesWritten === 0) throw new Error('CONVERSATION_UPLOAD_STATE_INVALID');
      written += bytesWritten;
      upload.receivedBytes += bytesWritten;
    }
    return upload.receivedBytes;
  }

  uploadStatus(raw: unknown): unknown {
    const payload = this.options.request(raw);
    const input = conversationUploadControlInputSchema.parse(payload.data);
    const upload = this.requireUpload(payload.userId, input.conversationId, input.uploadId);
    return { upload: conversationUploadSchema.parse(uploadProjection(upload)) };
  }

  assertUploadPending(userId: number, conversationId: string, uploadId: string): void {
    if (this.requireUpload(userId, conversationId, uploadId).status !== 'UPLOADING')
      throw new Error('CONVERSATION_UPLOAD_STATE_INVALID');
  }

  async completeUpload(raw: unknown): Promise<unknown> {
    const payload = this.options.request(raw);
    const input = conversationUploadControlInputSchema.parse(payload.data);
    const upload = this.requireUpload(payload.userId, input.conversationId, input.uploadId);
    if (upload.status === 'COMPLETED')
      return { upload: conversationUploadSchema.parse(uploadProjection(upload)) };
    if (upload.status !== 'UPLOADING' || upload.receivedBytes !== upload.size)
      throw new Error('CONVERSATION_UPLOAD_INCOMPLETE');
    const conversation = this.options.requireWritableConversation(
      payload.userId,
      upload.conversationId
    );
    const version = await this.options.loadTemplateVersion(
      conversation.activeVersionId,
      conversation.templateId
    );
    if (upload.size > version.draft.quotas.maxUploadBytes)
      throw new Error('CONVERSATION_QUOTA_EXCEEDED');
    await assertUploadTemporaryFile(upload.temporaryPath, upload.size);
    const handle = await open(upload.temporaryPath, 'r+');
    try {
      await handle.sync().catch(uploadFailure);
    } finally {
      await handle.close();
    }
    const createdAt = this.now();
    await utimes(upload.temporaryPath, new Date(createdAt), new Date(createdAt));
    const file: ConversationFileProjection = {
      id: upload.attachment
        ? upload.uploadId
        : this.options.store.fileProjectionId(upload.conversationId, 'FILE', upload.name),
      conversationId: upload.conversationId,
      category: upload.attachment ? 'ATTACHMENT' : 'FILE',
      relativePath: upload.attachment ? upload.uploadId + '/' + upload.name : upload.name,
      displayName: upload.name,
      mimeType: upload.mimeType,
      size: upload.size,
      createdAt,
      updatedAt: createdAt
    };
    if (upload.attachment) {
      const { temporaryDirectory } = await this.options.store.prepareScratch(conversation);
      const root = join(temporaryDirectory, 'attachments');
      await mkdir(root, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
      await withPinnedDirectory(root, async (pinned) => {
        const folder = join(pinned, upload.uploadId);
        await mkdir(folder, { mode: 0o700 });
        await withPinnedDirectory(join(root, upload.uploadId), (dir) =>
          rename(upload.temporaryPath, join(dir, upload.name))
        );
      }).catch(uploadFailure);
      upload.attachmentPath = join(root, file.relativePath);
      upload.file = file;
    } else
      upload.file = await this.options.store
        .registerFile(payload.userId, file, upload.temporaryPath)
        .catch(uploadFailure);
    upload.status = 'COMPLETED';
    clearTimeout(upload.idleTimer);
    if (!upload.attachment) this.releaseUploadName(upload.conversationId, upload.name);
    if (!upload.attachment)
      try {
        this.options.publish(upload.conversationId, {
          conversationId: upload.conversationId,
          kind: 'files',
          files: [],
          error: null
        });
      } catch {
        // Best-effort Watch delivery cannot roll a registered file back into staging.
      }
    return { upload: conversationUploadSchema.parse(uploadProjection(upload)) };
  }

  async cancelUpload(raw: unknown): Promise<unknown> {
    const payload = this.options.request(raw);
    const input = conversationUploadControlInputSchema.parse(payload.data);
    const upload = this.requireUpload(payload.userId, input.conversationId, input.uploadId);
    if (upload.status === 'COMPLETED') throw new Error('CONVERSATION_UPLOAD_STATE_INVALID');
    if (upload.status === 'UPLOADING') {
      await rm(upload.temporaryPath, { force: true });
      clearTimeout(upload.idleTimer);
      upload.status = 'CANCELLED';
      if (!upload.attachment) this.releaseUploadName(upload.conversationId, upload.name);
    }
    return { upload: conversationUploadSchema.parse(uploadProjection(upload)) };
  }

  private requireUpload(userId: number, conversationId: string, uploadId: string): ActiveUpload {
    this.options.store.requireConversation(userId, conversationId);
    const upload = this.uploads.get(uploadId);
    if (
      upload === undefined ||
      upload.userId !== userId ||
      upload.conversationId !== conversationId
    )
      throw new Error('CONVERSATION_UPLOAD_NOT_FOUND');
    return upload;
  }

  async requireAttachment(
    userId: number,
    conversationId: string,
    fileId: string
  ): Promise<ConversationFileProjection> {
    const file = await this.resolveFile(userId, conversationId, fileId);
    await assertRegularFile(this.attachmentPath(userId, file), file.size);
    return file;
  }

  /** A receipt outlives the scratch file. Revalidate before advertising an
   * attachment for preview; actual reads validate the opened handle instead. */
  async describeFile(userId: number, conversationId: string, fileId: string) {
    const file = await this.resolveFile(userId, conversationId, fileId);
    if (file.category === 'ATTACHMENT') {
      await assertRegularFile(this.attachmentPath(userId, file), file.size).catch(() => {
        throw new Error('CONVERSATION_FILE_NOT_FOUND');
      });
    }
    return file;
  }

  /** A completed message upload is readable by ID, never a directory projection. */
  async resolveFile(
    userId: number,
    conversationId: string,
    fileId: string
  ): Promise<ConversationFileProjection> {
    if (!this.uploads.get(fileId)?.attachment)
      return this.options.store.requireFile(userId, conversationId, fileId);
    const file = this.requireUpload(userId, conversationId, fileId).file;
    if (!file) throw new Error('CONVERSATION_ATTACHMENT_INVALID');
    return file;
  }

  attachmentPath(userId: number, file: ConversationFileProjection): string {
    if (file.category !== 'ATTACHMENT') return this.options.store.filePath(userId, file);
    const path = this.uploads.get(file.id)?.attachmentPath;
    if (!path) throw new Error('CONVERSATION_ATTACHMENT_INVALID');
    return path;
  }

  async cancelConversationUploads(userId: number, conversationId: string): Promise<void> {
    for (const upload of this.uploads.values()) {
      if (upload.userId !== userId || upload.conversationId !== conversationId) continue;
      if (upload.status === 'UPLOADING') {
        clearTimeout(upload.idleTimer);
        upload.status = 'CANCELLED';
        await rm(upload.temporaryPath, { force: true }).catch(() => undefined);
        if (!upload.attachment) this.releaseUploadName(upload.conversationId, upload.name);
      }
    }
  }

  private async allocateUploadName(
    filesDirectory: string,
    conversationId: string,
    requestedName: string
  ): Promise<string> {
    const entries = await withPinnedDirectory(filesDirectory, (dir) =>
      readdir(dir, { withFileTypes: true })
    );
    const existingNames = new Set(
      entries
        .filter((entry) => entry.isFile() || entry.isDirectory())
        .map((entry) => canonicalUploadName(entry.name))
    );
    // An attachment is never an instruction source, even when no preferences exist yet.
    existingNames.add(canonicalUploadName('AGENTS.md'));
    const parts = uploadNameParts(requestedName);
    let index = parts.index;
    for (;;) {
      const candidate = uploadNameCandidate(parts, index);
      const canonical = canonicalUploadName(candidate);
      if (existingNames.has(canonical) || this.isUploadNameReserved(conversationId, canonical)) {
        index = Math.max(1, index + 1);
        continue;
      }
      this.reserveUploadName(conversationId, canonical);
      let target: Stats | undefined;
      try {
        target = await lstat(join(filesDirectory, candidate));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate;
        this.releaseUploadName(conversationId, candidate);
        throw error;
      }
      if (target === undefined) return candidate;
      this.releaseUploadName(conversationId, candidate);
      if (!target.isFile() && !target.isDirectory()) throw new Error('CONVERSATION_FILE_INVALID');
      existingNames.add(canonical);
      index = Math.max(1, index + 1);
    }
  }

  private isUploadNameReserved(conversationId: string, canonicalName: string): boolean {
    return this.uploadNameReservations.get(conversationId)?.has(canonicalName) ?? false;
  }

  private reserveUploadName(conversationId: string, canonicalName: string): void {
    const reserved = this.uploadNameReservations.get(conversationId) ?? new Set<string>();
    reserved.add(canonicalName);
    this.uploadNameReservations.set(conversationId, reserved);
  }

  private releaseUploadName(conversationId: string, name: string): void {
    const reserved = this.uploadNameReservations.get(conversationId);
    if (reserved === undefined) return;
    reserved.delete(canonicalUploadName(name));
    if (reserved.size === 0) this.uploadNameReservations.delete(conversationId);
  }
}

function uploadPreflightStatus(
  { name, size }: { readonly name: string; readonly size: number },
  maxUploadBytes: number
) {
  if (Buffer.byteLength(name) > MAX_UPLOAD_NAME_BYTES) return 'INVALID_NAME';
  return size > maxUploadBytes ? 'TOO_LARGE' : 'READY';
}

function canonicalUploadName(name: string): string {
  return name.normalize('NFKC').toLocaleLowerCase();
}

function uploadNameParts(name: string): {
  readonly stem: string;
  readonly extension: string;
  readonly index: number;
} {
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const stem = dot > 0 ? name.slice(0, dot) : name;
  // Only advance canonical suffixes with enough integer precision for subsequent retries.
  const suffix = /^(.+) \(([1-9]\d{0,14})\)$/u.exec(stem);
  return suffix
    ? { stem: suffix[1]!, extension, index: Number(suffix[2]) }
    : { stem, extension, index: 0 };
}

function uploadNameCandidate(
  { stem, extension }: { readonly stem: string; readonly extension: string },
  index: number
): string {
  if (index === 0) return stem + extension;
  const suffix = ` (${index})`;
  const budget = MAX_UPLOAD_NAME_BYTES - Buffer.byteLength(suffix);
  const prefix = truncateUploadStem(stem, budget - Buffer.byteLength(extension));
  // An unusually long extension may leave no room for even one code point.
  return prefix
    ? prefix + suffix + extension
    : truncateUploadStem(stem + extension, budget) + suffix;
}

function truncateUploadStem(stem: string, maximumBytes: number): string {
  if (Buffer.byteLength(stem) <= maximumBytes) return stem;
  let prefix = '';
  for (const character of stem) {
    maximumBytes -= Buffer.byteLength(character);
    if (maximumBytes < 0) break;
    prefix += character;
  }
  return prefix;
}

function uploadProjection(upload: ActiveUpload) {
  return {
    uploadId: upload.uploadId,
    conversationId: upload.conversationId,
    name: upload.name,
    mimeType: upload.mimeType,
    receivedBytes: upload.receivedBytes,
    size: upload.size,
    status: upload.status,
    ...(upload.file === undefined ? {} : { file: upload.file })
  };
}

async function assertUploadTemporaryFile(path: string, expectedSize: number): Promise<void> {
  const metadata = await lstat(path).catch(() => {
    throw new Error('CONVERSATION_UPLOAD_STATE_INVALID');
  });
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1 ||
    metadata.size !== expectedSize
  )
    throw new Error('CONVERSATION_UPLOAD_STATE_INVALID');
}

// XFS can report allocation failure as ENOSPC even when only a project is full.
function uploadFailure(error: unknown): never {
  const code = (error as NodeJS.ErrnoException)?.code;
  throw code === 'EDQUOT' || code === 'ENOSPC' ? new Error('CONVERSATION_QUOTA_EXCEEDED') : error;
}

import type { FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { readBoundedFileBytes } from '../util/bounded-file-read.js';
import type { NodeWorkspace } from './contracts.js';
import type { NodeMessageAttachmentInput } from '../runtime-model.js';
import {
  isRunnerImageMime,
  parseComposerAttachmentUpload,
  MAX_COMPOSER_ATTACHMENT_BYTES,
  MAX_COMPOSER_ATTACHMENTS_BYTES
} from '../session/attachments.js';
import { preflightWorkspaceUpload, workspaceUploadTemporaryName } from './files.js';

export interface ActiveWorkspaceUpload {
  readonly id: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly workspacePath: string;
  readonly targetPath: string;
  readonly temporaryPath: string;
  readonly size: number;
  readonly overwrite: boolean;
  readonly directSha256?: string;
  readonly streamStaging?: boolean;
  writing?: boolean;
  streamOpen?: boolean;
  completing?: boolean;
  cancelled?: boolean;
  readonly composerAttachment?: {
    readonly id: string;
    readonly name: string;
    readonly mime: string;
  };
  readonly handle: FileHandle;
  receivedBytes: number;
  readonly timer: NodeJS.Timeout;
}

export interface CompletedComposerAttachment {
  readonly id: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly targetPath: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly expiresAt: number;
  reserved: boolean;
  timer: NodeJS.Timeout | undefined;
}

const CHUNK_BYTES = 512 * 1024;
const TTL_MS = 60 * 60_000;

export interface ResolvedComposerAttachment {
  readonly name: string;
  readonly mime: string;
  readonly inline?: NodeMessageAttachmentInput;
  readonly path: string;
  readonly resourcePath: string;
}

export interface ComposerAttachmentReservation {
  readonly attachments: readonly ResolvedComposerAttachment[];
  commit(retain: (directories: readonly string[]) => void): void;
  release(): void;
}

/** Owns Workspace staging, target reservations and temporary Composer attachments. */
export class WorkspaceUploadService {
  private readonly uploads = new Map<string, ActiveWorkspaceUpload>();
  private readonly composerAttachments = new Map<string, CompletedComposerAttachment>();
  private readonly creatingTargets = new Set<string>();

  constructor(
    private readonly onCompleted: (workspaceId: string) => void,
    private readonly temporaryRoot: () => string
  ) {}

  async preflight(workspace: NodeWorkspace, input: Record<string, unknown>) {
    if (
      (input.directory !== undefined && typeof input.directory !== 'string') ||
      !Array.isArray(input.files) ||
      input.files.length === 0 ||
      input.files.some((file) => !plain(file) || typeof file.name !== 'string')
    )
      throw new Error('UPLOAD_INVALID');
    const seen = new Set<string>();
    return Promise.all(
      input.files.map(async (file) => {
        const name = (file as { name: string }).name;
        if (seen.has(name)) return { name, status: 'INVALID_NAME', path: null };
        seen.add(name);
        const target = await preflightWorkspaceUpload(
          workspace.path,
          typeof input.directory === 'string' ? input.directory : '.',
          name
        );
        return { name, status: target.status, path: target.path || null };
      })
    );
  }

  async create(workspace: NodeWorkspace, input: Record<string, unknown>): Promise<UploadStatus> {
    const attachment = parseComposerAttachmentUpload(input);
    if (
      (input.directory !== undefined && typeof input.directory !== 'string') ||
      typeof input.name !== 'string' ||
      !Number.isSafeInteger(input.size) ||
      (input.size as number) < 0 ||
      typeof input.overwrite !== 'boolean' ||
      (input.sha256 !== undefined &&
        (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(input.sha256))) ||
      (attachment !== undefined && input.directory !== undefined)
    )
      throw new Error('UPLOAD_INVALID');
    const target =
      attachment === undefined
        ? await preflightWorkspaceUpload(
            workspace.path,
            typeof input.directory === 'string' ? input.directory : '.',
            input.name
          )
        : await this.attachmentTarget(attachment.id, input.name);
    if (target.status === 'INVALID_NAME') throw new Error('UPLOAD_NAME_INVALID');
    if (target.status === 'EXISTS_DIRECTORY') throw new Error('UPLOAD_TARGET_DIRECTORY');
    if (target.status === 'EXISTS_FILE' && !input.overwrite)
      throw new Error('UPLOAD_TARGET_EXISTS');
    const attachmentKey = attachment === undefined ? undefined : `attachment:${attachment.id}`;
    if (attachmentKey !== undefined && attachment !== undefined) {
      if (
        this.creatingTargets.has(attachmentKey) ||
        this.composerAttachments.has(attachment.id) ||
        [...this.uploads.values()].some((upload) => upload.composerAttachment?.id === attachment.id)
      )
        throw new Error('COMPOSER_ATTACHMENT_INVALID');
    }
    if (
      this.creatingTargets.has(target.absolutePath) ||
      [...this.uploads.values()].some((upload) => upload.targetPath === target.absolutePath)
    ) {
      throw new Error('UPLOAD_TARGET_BUSY');
    }
    // Reserve through the asynchronous file open, then hand ownership to the staged upload.
    this.creatingTargets.add(target.absolutePath);
    if (attachmentKey !== undefined) this.creatingTargets.add(attachmentKey);
    try {
      const id = randomUUID();
      const temporaryPath = resolve(dirname(target.absolutePath), workspaceUploadTemporaryName(id));
      const handle = await open(temporaryPath, 'wx+');
      const timer = setTimeout(() => {
        const upload = this.uploads.get(id);
        if (upload !== undefined) void this.remove(upload).catch(() => undefined);
      }, TTL_MS);
      const upload: ActiveWorkspaceUpload = {
        id,
        workspaceId: workspace.id,
        workspacePath: workspace.path,
        path: target.path,
        targetPath: target.absolutePath,
        temporaryPath,
        size: input.size as number,
        overwrite: input.overwrite,
        ...(typeof input.sha256 === 'string' ? { directSha256: input.sha256 } : {}),
        ...(input.streamStaging === true ? { streamStaging: true } : {}),
        ...(attachment === undefined ? {} : { composerAttachment: attachment }),
        handle,
        receivedBytes: 0,
        timer
      };
      this.uploads.set(id, upload);
      return this.status(id);
    } finally {
      this.creatingTargets.delete(target.absolutePath);
      if (attachmentKey !== undefined) this.creatingTargets.delete(attachmentKey);
    }
  }

  async write(input: Record<string, unknown>, fromStream = false): Promise<UploadStatus> {
    if (
      typeof input.uploadId !== 'string' ||
      !Number.isSafeInteger(input.offset) ||
      (input.offset as number) < 0 ||
      !(input.bytes instanceof Uint8Array)
    )
      throw new Error('UPLOAD_CHUNK_INVALID');
    const upload = this.require(input.uploadId);
    if (upload.completing || (upload.streamStaging && !fromStream))
      throw new Error('UPLOAD_TARGET_BUSY');
    if (upload.writing) throw new Error('UPLOAD_OFFSET_INVALID');
    if (input.offset !== upload.receivedBytes) throw new Error('UPLOAD_OFFSET_INVALID');
    const { bytes } = input;
    if (bytes.length === 0 || bytes.length > CHUNK_BYTES) throw new Error('UPLOAD_CHUNK_INVALID');
    if (upload.receivedBytes + bytes.length > upload.size) throw new Error('UPLOAD_SIZE_INVALID');
    upload.writing = true;
    try {
      const result = await upload.handle.write(bytes, 0, bytes.length, upload.receivedBytes);
      if (result.bytesWritten !== bytes.length) throw new Error('UPLOAD_WRITE_FAILED');
      upload.receivedBytes += bytes.length;
      return this.status(upload.id);
    } finally {
      upload.writing = false;
    }
  }

  openStreamUpload(
    workspace: NodeWorkspace,
    input: { uploadId: string; path: string; size: number; sha256: string; overwrite: boolean }
  ) {
    const upload = this.require(input.uploadId);
    if (
      !upload.streamStaging ||
      upload.workspaceId !== workspace.id ||
      upload.workspacePath !== workspace.path ||
      upload.path !== input.path ||
      upload.size !== input.size ||
      upload.overwrite !== input.overwrite ||
      upload.composerAttachment !== undefined
    )
      throw new Error('UPLOAD_NOT_FOUND');
    if (upload.directSha256 !== input.sha256) throw new Error('UPLOAD_SOURCE_MISMATCH');
    if (upload.streamOpen || upload.writing || upload.completing)
      throw new Error('UPLOAD_TARGET_BUSY');
    upload.streamOpen = true;
    let owned = true;
    const release = () => {
      if (!owned) return;
      owned = false;
      delete upload.streamOpen;
    };
    return {
      offset: upload.receivedBytes,
      write: (bytes: Uint8Array) => this.writeDirect(upload.id, bytes, true),
      complete: async () => release(),
      // The task owns explicit cleanup by ID across both paths; dropping the stream releases only its writer.
      cancel: async () => {},
      release
    };
  }

  createComposerUpload(
    workspace: NodeWorkspace,
    input: {
      readonly path: string;
      readonly size: number;
      readonly sha256: string;
      readonly overwrite: boolean;
      readonly attachment: { readonly id: string; readonly mime: string };
    }
  ): Promise<UploadStatus> {
    return this.create(workspace, {
      name: posix.basename(input.path.replaceAll('\\', '/')),
      size: input.size,
      overwrite: input.overwrite,
      sha256: input.sha256,
      composerAttachmentId: input.attachment.id,
      mime: input.attachment.mime
    });
  }

  async writeDirect(uploadId: string, bytes: Uint8Array, fromStream = false): Promise<number> {
    const status = await this.write(
      {
        uploadId,
        offset: this.status(uploadId).receivedBytes,
        bytes
      },
      fromStream
    );
    return status.receivedBytes;
  }

  async completeDirect(uploadId: string, size: number, signal?: AbortSignal): Promise<void> {
    const upload = this.require(uploadId);
    if (size !== upload.size || upload.receivedBytes !== upload.size)
      throw new Error('UPLOAD_SIZE_INVALID');
    await this.complete(uploadId, signal);
  }

  private async verifyDigest(upload: ActiveWorkspaceUpload, signal?: AbortSignal): Promise<void> {
    const hash = createHash('sha256');
    let length = 0;
    for await (const bytes of upload.handle.createReadStream({ start: 0, autoClose: false })) {
      this.assertActive(upload, signal);
      length += bytes.length;
      if (length > upload.size) throw new Error('UPLOAD_STAGING_INVALID');
      hash.update(bytes);
    }
    this.assertActive(upload, signal);
    if (length !== upload.size) throw new Error('UPLOAD_STAGING_INVALID');
    if (hash.digest('hex') !== upload.directSha256) {
      await this.remove(upload);
      throw new Error('DIRECT_INTEGRITY_FAILED');
    }
  }

  status(uploadId: unknown, workspaceId?: unknown): UploadStatus {
    const upload = this.require(uploadId, workspaceId);
    return {
      uploadId: upload.id,
      path: upload.path,
      receivedBytes: upload.receivedBytes,
      size: upload.size
    };
  }

  async complete(uploadId: unknown, signal?: AbortSignal): Promise<UploadStatus> {
    const upload = this.require(uploadId);
    if (upload.streamOpen || upload.writing || upload.completing)
      throw new Error('UPLOAD_TARGET_BUSY');
    if (upload.receivedBytes !== upload.size) throw new Error('UPLOAD_INCOMPLETE');
    upload.completing = true;
    try {
      return await this.commit(upload, signal);
    } finally {
      delete upload.completing;
    }
  }

  private async commit(upload: ActiveWorkspaceUpload, signal?: AbortSignal): Promise<UploadStatus> {
    if (upload.directSha256 !== undefined) await this.verifyDigest(upload, signal);
    await upload.handle.sync();
    this.assertActive(upload, signal);
    await upload.handle.close();
    await this.validateCommit(upload);
    this.assertActive(upload, signal);
    if (upload.overwrite) {
      await rename(upload.temporaryPath, upload.targetPath);
    } else {
      try {
        await link(upload.temporaryPath, upload.targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new Error('UPLOAD_TARGET_EXISTS');
        throw error;
      }
      await rm(upload.temporaryPath);
    }
    clearTimeout(upload.timer);
    this.uploads.delete(upload.id);
    this.onCompleted(upload.workspaceId);
    if (upload.composerAttachment !== undefined) {
      const attachment: CompletedComposerAttachment = {
        id: upload.composerAttachment.id,
        workspaceId: upload.workspaceId,
        path: upload.path,
        targetPath: upload.targetPath,
        name: upload.composerAttachment.name,
        mime: upload.composerAttachment.mime,
        size: upload.size,
        expiresAt: Date.now() + TTL_MS,
        reserved: false,
        timer: undefined
      };
      this.composerAttachments.set(attachment.id, attachment);
      this.scheduleAttachmentExpiry(attachment);
    }
    return {
      uploadId: upload.id,
      path: upload.path,
      receivedBytes: upload.receivedBytes,
      size: upload.size
    };
  }

  async cancel(uploadId: unknown, workspaceId?: unknown): Promise<void> {
    if (typeof uploadId !== 'string') throw new Error('UPLOAD_NOT_FOUND');
    const active = this.uploads.get(uploadId);
    if (active !== undefined) {
      if (workspaceId !== undefined && active.workspaceId !== workspaceId)
        throw new Error('UPLOAD_NOT_FOUND');
      return this.remove(active);
    }
    const attachment = this.composerAttachments.get(uploadId);
    if (
      attachment === undefined ||
      (workspaceId !== undefined && attachment.workspaceId !== workspaceId)
    )
      throw new Error('UPLOAD_NOT_FOUND');
    if (attachment.reserved) throw new Error('COMPOSER_ATTACHMENT_UNAVAILABLE');
    await this.removeCompleted(attachment);
  }

  async reserve(
    workspaceId: string,
    ids: readonly string[]
  ): Promise<ComposerAttachmentReservation> {
    if (new Set(ids).size !== ids.length) throw new Error('COMPOSER_ATTACHMENT_UNAVAILABLE');
    const storedAttachments = ids.map((id) => {
      const stored = this.composerAttachments.get(id);
      if (stored === undefined || stored.workspaceId !== workspaceId || stored.reserved)
        throw new Error('COMPOSER_ATTACHMENT_UNAVAILABLE');
      return stored;
    });
    for (const stored of storedAttachments) {
      stored.reserved = true;
      clearTimeout(stored.timer);
      stored.timer = undefined;
    }
    let active = true;
    const assertReserved = () => {
      if (
        !active ||
        storedAttachments.some((stored) => this.composerAttachments.get(stored.id) !== stored)
      )
        throw new Error('COMPOSER_ATTACHMENT_UNAVAILABLE');
    };
    const release = () => {
      if (!active) return;
      active = false;
      for (const stored of storedAttachments) {
        if (this.composerAttachments.get(stored.id) !== stored) continue;
        stored.reserved = false;
        this.scheduleAttachmentExpiry(stored);
      }
    };
    try {
      // Uploads are file-backed. Bound only the optional inline copy for vision and restart.
      const restorable =
        storedAttachments.every(({ size }) => size > 0 && size <= MAX_COMPOSER_ATTACHMENT_BYTES) &&
        storedAttachments.reduce((total, file) => total + file.size, 0) <=
          MAX_COMPOSER_ATTACHMENTS_BYTES;
      let remaining = MAX_COMPOSER_ATTACHMENTS_BYTES;
      const attachments: ResolvedComposerAttachment[] = [];
      for (const stored of storedAttachments) {
        const metadata = await lstat(stored.targetPath).catch(() => undefined);
        if (
          metadata === undefined ||
          metadata.isSymbolicLink() ||
          !metadata.isFile() ||
          metadata.size !== stored.size
        )
          throw new Error('COMPOSER_ATTACHMENT_UNAVAILABLE');
        const { name, mime, size } = stored;
        let inline: NodeMessageAttachmentInput | undefined;
        if (
          restorable ||
          (isRunnerImageMime(mime) &&
            size > 0 &&
            size <= Math.min(remaining, MAX_COMPOSER_ATTACHMENT_BYTES))
        ) {
          const handle = await open(stored.targetPath, 'r');
          try {
            const bytes = await readBoundedFileBytes(
              handle,
              size,
              'COMPOSER_ATTACHMENT_UNAVAILABLE'
            );
            if (bytes.length !== size) throw new Error('COMPOSER_ATTACHMENT_UNAVAILABLE');
            inline = { name, mime, dataBase64: bytes.toString('base64') };
            remaining -= size;
          } finally {
            await handle.close();
          }
        }
        attachments.push({
          name,
          mime,
          ...(inline ? { inline } : {}),
          path: stored.targetPath,
          resourcePath: stored.path
        });
      }
      assertReserved();
      return {
        attachments,
        commit: (retain) => {
          assertReserved();
          retain(storedAttachments.map((stored) => dirname(stored.targetPath)));
          for (const stored of storedAttachments) this.composerAttachments.delete(stored.id);
          active = false;
        },
        release
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.uploads.values()].map((upload) => this.remove(upload)));
    for (const attachment of this.composerAttachments.values())
      await this.removeCompleted(attachment);
    this.composerAttachments.clear();
  }

  fileResource(workspaceId: string, resourcePath: string): string | undefined {
    for (const attachment of this.composerAttachments.values())
      if (attachment.workspaceId === workspaceId && attachment.path === resourcePath)
        return attachment.targetPath;
    return undefined;
  }

  private require(id: unknown, workspaceId?: unknown): ActiveWorkspaceUpload {
    if (typeof id !== 'string') throw new Error('UPLOAD_NOT_FOUND');
    const upload = this.uploads.get(id);
    if (
      upload === undefined ||
      upload.cancelled ||
      (workspaceId !== undefined && upload.workspaceId !== workspaceId)
    )
      throw new Error('UPLOAD_NOT_FOUND');
    return upload;
  }
  private assertActive(upload: ActiveWorkspaceUpload, signal?: AbortSignal): void {
    if (this.uploads.get(upload.id) !== upload || upload.cancelled || signal?.aborted)
      throw new Error('UPLOAD_CANCELLED');
  }
  private async validateCommit(upload: ActiveWorkspaceUpload): Promise<void> {
    if (upload.composerAttachment === undefined) {
      const target = await preflightWorkspaceUpload(
        upload.workspacePath,
        posix.dirname(upload.path),
        posix.basename(upload.path)
      );
      if (target.absolutePath !== upload.targetPath || target.path !== upload.path)
        throw new Error('UPLOAD_TARGET_INVALID');
      if (target.status === 'EXISTS_DIRECTORY') throw new Error('UPLOAD_TARGET_DIRECTORY');
      if (target.status === 'INVALID_NAME') throw new Error('UPLOAD_NAME_INVALID');
      if (target.status === 'EXISTS_FILE' && !upload.overwrite)
        throw new Error('UPLOAD_TARGET_EXISTS');
    } else {
      const target = await lstat(upload.targetPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (target?.isSymbolicLink()) throw new Error('FILE_PATH_ESCAPE');
      if (target !== undefined && (!target.isFile() || !upload.overwrite))
        throw new Error('UPLOAD_TARGET_EXISTS');
    }
    const parent = await lstat(dirname(upload.targetPath));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('UPLOAD_TARGET_INVALID');
    const staging = await lstat(upload.temporaryPath);
    if (!staging.isFile() || staging.isSymbolicLink() || staging.size !== upload.size)
      throw new Error('UPLOAD_STAGING_INVALID');
  }
  private async remove(upload: ActiveWorkspaceUpload): Promise<void> {
    upload.cancelled = true;
    clearTimeout(upload.timer);
    await upload.handle.close().catch(() => undefined);
    const parent = await lstat(dirname(upload.temporaryPath));
    const staging = await lstat(upload.temporaryPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      (staging !== undefined && (!staging.isFile() || staging.isSymbolicLink()))
    )
      throw new Error('UPLOAD_CLEANUP_FAILED');
    if (staging !== undefined) await rm(upload.temporaryPath, { force: true });
    if (upload.composerAttachment !== undefined)
      await rm(dirname(upload.targetPath), { recursive: true, force: true });
    this.uploads.delete(upload.id);
  }
  private async removeCompleted(attachment: CompletedComposerAttachment): Promise<void> {
    if (this.composerAttachments.get(attachment.id) !== attachment) return;
    this.composerAttachments.delete(attachment.id);
    clearTimeout(attachment.timer);
    await rm(dirname(attachment.targetPath), { recursive: true, force: true }).catch(
      () => undefined
    );
  }
  private scheduleAttachmentExpiry(attachment: CompletedComposerAttachment): void {
    attachment.timer = setTimeout(
      () => {
        if (!attachment.reserved) void this.removeCompleted(attachment);
      },
      Math.max(0, attachment.expiresAt - Date.now())
    );
    attachment.timer.unref();
  }
  private async attachmentTarget(id: string, name: string) {
    const temp = this.temporaryRoot();
    await mkdir(temp, { recursive: true, mode: 0o700 });
    await safeDirectory(temp);
    const directory = join(temp, id);
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error('COMPOSER_ATTACHMENT_INVALID');
      throw error;
    }
    await safeDirectory(directory);
    return {
      path: `mar-attachment://${id}/${name}`,
      absolutePath: join(directory, name),
      status: 'READY' as const
    };
  }
}

interface UploadStatus {
  readonly uploadId: string;
  readonly path: string;
  readonly receivedBytes: number;
  readonly size: number;
}
async function safeDirectory(path: string): Promise<void> {
  const value = await lstat(path);
  if (!value.isDirectory() || value.isSymbolicLink())
    throw new Error('COMPOSER_ATTACHMENT_DIRECTORY_INVALID');
}
function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

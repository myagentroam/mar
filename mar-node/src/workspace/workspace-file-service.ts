import { FileIndexPool, type FileIndexLimits } from './file-index-pool.js';
import { basename, dirname, isAbsolute, relative, resolve, win32 } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { imagePreviewOptionsSchema, isComposerAttachmentResourcePath } from '@myagentroam/protocol';
import type { NodeWorkspace } from './contracts.js';
import {
  describeFileContent,
  listWorkspaceFiles,
  mutateWorkspaceFile,
  normalizeFilePreviewPath,
  readAbsoluteFileContentRange,
  readFileForImagePreview,
  readWorkspaceFileContentRange,
  readAbsoluteTextFile,
  readWorkspaceTextFile,
  streamFileContent,
  writeWorkspaceTextFile
} from './files.js';
import { revealWorkspaceFileInFileManager } from './workspace-file-manager-service.js';
import {
  imagePreviews,
  imagePreviewSourceLimit,
  type ImagePreview
} from '../service/image-preview-service.js';

export class WorkspaceFileService {
  private readonly fileIndexes: FileIndexPool;
  private readonly mutationTails = new Map<string, Promise<void>>();
  constructor(
    private readonly onInvalidated: (workspaceId: string) => void,
    indexLimits: FileIndexLimits = {},
    private readonly attachmentResource: (
      workspaceId: string,
      path: string
    ) => string | undefined = () => undefined
  ) {
    this.fileIndexes = new FileIndexPool(indexLimits);
  }

  async list(workspace: NodeWorkspace, input: Record<string, unknown>): Promise<unknown> {
    if (
      (input.path !== undefined && typeof input.path !== 'string') ||
      (input.cursor !== undefined && typeof input.cursor !== 'string') ||
      (input.followSingleChild !== undefined && input.followSingleChild !== true) ||
      (input.limit !== undefined &&
        (!Number.isInteger(input.limit) ||
          (input.limit as number) < 1 ||
          (input.limit as number) > 200))
    )
      throw new Error('DIRECTORY_CURSOR_INVALID');
    return listWorkspaceFiles(
      workspace.path,
      typeof input.path === 'string' ? input.path : '.',
      typeof input.cursor === 'string' ? input.cursor : undefined,
      typeof input.limit === 'number' ? input.limit : undefined,
      input.followSingleChild === true
    );
  }

  async read(
    workspace: NodeWorkspace,
    input: Record<string, unknown>,
    workspacePath = workspace.path
  ): Promise<unknown> {
    if (
      typeof input.path !== 'string' ||
      (input.offset !== undefined &&
        (!Number.isInteger(input.offset) || (input.offset as number) < 0)) ||
      (input.limit !== undefined &&
        (!Number.isInteger(input.limit) ||
          (input.limit as number) < 1 ||
          (input.limit as number) > 512 * 1024))
    )
      throw new Error('FILE_RANGE_INVALID');
    const offset = typeof input.offset === 'number' ? input.offset : 0;
    const limit = typeof input.limit === 'number' ? input.limit : 512 * 1024;
    if (input.path.startsWith('mar-attachment:')) {
      const target = await this.resolveAttachmentResource(workspace.id, input.path);
      return {
        ...(await readWorkspaceTextFile(dirname(target), basename(target), offset, limit)),
        path: input.path
      };
    }
    const path = normalizeFilePreviewPath(input.path);
    if (workspacePath !== workspace.path && isFilePreviewAbsolutePath(path))
      throw new Error('FILE_PATH_ESCAPE');
    return isFilePreviewAbsolutePath(path)
      ? readAbsoluteTextFile(path, offset, limit)
      : readWorkspaceTextFile(workspacePath, path, offset, limit);
  }

  async readContent(
    workspace: NodeWorkspace,
    input: Record<string, unknown>,
    workspacePath = workspace.path
  ): Promise<unknown> {
    if (
      typeof input.path !== 'string' ||
      (input.offset !== undefined &&
        (!Number.isInteger(input.offset) || (input.offset as number) < 0)) ||
      (input.limit !== undefined &&
        (!Number.isInteger(input.limit) ||
          (input.limit as number) < 1 ||
          (input.limit as number) > 512 * 1024))
    )
      throw new Error('FILE_RANGE_INVALID');
    const source = await this.resolveContentSource(
      workspace,
      input.path,
      workspacePath,
      input.previewDirectory
    );
    const offset = typeof input.offset === 'number' ? input.offset : 0;
    const limit = typeof input.limit === 'number' ? input.limit : 512 * 1024;
    const result =
      source.root === undefined
        ? await readAbsoluteFileContentRange(source.path, offset, limit)
        : await readWorkspaceFileContentRange(source.root, source.path, offset, limit);
    return source.attachment ? { ...result, path: input.path } : result;
  }

  private async resolveContentSource(
    workspace: NodeWorkspace,
    requestedPath: string,
    workspacePath: string,
    previewDirectory?: unknown
  ) {
    if (requestedPath.startsWith('mar-attachment:')) {
      if (previewDirectory !== undefined) throw new Error('FILE_PATH_ESCAPE');
      const target = await this.resolveAttachmentResource(workspace.id, requestedPath);
      return { path: basename(target), root: dirname(target), attachment: true };
    }
    const path = normalizeFilePreviewPath(requestedPath);
    if (workspacePath !== workspace.path && isFilePreviewAbsolutePath(path))
      throw new Error('FILE_PATH_ESCAPE');
    if (previewDirectory !== undefined) {
      if (
        typeof previewDirectory !== 'string' ||
        isFilePreviewAbsolutePath(path) ||
        isFilePreviewAbsolutePath(previewDirectory)
      )
        throw new Error('FILE_PATH_ESCAPE');
      const root = await realpath(resolve(workspacePath, previewDirectory));
      const target = await realpath(resolve(workspacePath, path));
      const suffix = relative(root, target);
      if (
        suffix === '..' ||
        suffix.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
        isAbsolute(suffix)
      )
        throw new Error('FILE_PATH_ESCAPE');
    }
    return { path, root: isFilePreviewAbsolutePath(path) ? undefined : workspacePath };
  }

  async previewImage(
    workspace: NodeWorkspace,
    input: Record<string, unknown>,
    workspacePath = workspace.path
  ): Promise<ImagePreview> {
    const preview = imagePreviewOptionsSchema.parse(input.preview);
    if (typeof input.path !== 'string') throw new Error('FILE_RANGE_INVALID');
    const source = await this.resolveContentSource(
      workspace,
      input.path,
      workspacePath,
      input.previewDirectory
    );
    const bytes = await readFileForImagePreview(
      source.path,
      source.root,
      imagePreviewSourceLimit(preview)
    );
    return imagePreviews.create(bytes, preview);
  }

  private async resolveAttachmentResource(workspaceId: string, path: string): Promise<string> {
    if (!isComposerAttachmentResourcePath(path)) throw new Error('FILE_PATH_ESCAPE');
    const target = this.attachmentResource(workspaceId, path);
    if (target === undefined) throw new Error('FILE_NOT_FOUND');
    const [directory, file] = await Promise.all([lstat(dirname(target)), lstat(target)]).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') throw new Error('FILE_NOT_FOUND');
        throw error;
      }
    );
    if (directory.isSymbolicLink() || file.isSymbolicLink()) throw new Error('FILE_PATH_ESCAPE');
    if (!directory.isDirectory() || !file.isFile()) throw new Error('FILE_NOT_REGULAR');
    return target;
  }

  async *readDirect(
    workspace: NodeWorkspace,
    input: {
      readonly path: string;
      readonly size: number | null;
      readonly range?: {
        readonly offset: number;
        readonly length: number;
      };
    },
    workspacePath = workspace.path
  ): AsyncIterable<Uint8Array> {
    const source = await this.resolveContentSource(workspace, input.path, workspacePath);
    yield* streamFileContent(source.path, source.root, input.size, input.range);
  }

  async directMetadata(
    workspace: NodeWorkspace,
    input: Record<string, unknown>,
    workspacePath = workspace.path
  ): Promise<{
    readonly size: number;
    readonly revision: string;
    readonly range?: { readonly offset: number; readonly length: number };
  }> {
    if (typeof input.path !== 'string') throw new Error('FILE_RANGE_INVALID');
    if (
      input.offset !== undefined ||
      input.length !== undefined ||
      input.size !== undefined ||
      input.revision !== undefined
    ) {
      if (
        !Number.isSafeInteger(input.offset) ||
        (input.offset as number) < 0 ||
        !Number.isSafeInteger(input.length) ||
        (input.length as number) < 1 ||
        (input.length as number) > 512 * 1024 ||
        !Number.isSafeInteger(input.size) ||
        (input.size as number) < 0 ||
        typeof input.revision !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(input.revision)
      )
        throw new Error('FILE_RANGE_INVALID');
      const offset = input.offset as number;
      const length = input.length as number;
      const expectedSize = input.size as number;
      if (offset + length > expectedSize) throw new Error('FILE_RANGE_INVALID');
      const source = await this.resolveContentSource(workspace, input.path, workspacePath);
      const metadata = await describeFileContent(source.path, source.root);
      if (metadata.size !== expectedSize) throw new Error('DIRECT_FILE_REVISION_CHANGED');
      return {
        ...metadata,
        range: { offset, length }
      };
    }
    const source = await this.resolveContentSource(workspace, input.path, workspacePath);
    return describeFileContent(source.path, source.root);
  }

  async write(workspace: NodeWorkspace, input: Record<string, unknown>): Promise<unknown> {
    if (
      input.repositoryPath !== undefined ||
      input.worktreePath !== undefined ||
      typeof input.path !== 'string' ||
      typeof input.content !== 'string' ||
      typeof input.expectedRevision !== 'string'
    )
      throw new Error('FILE_WRITE_INVALID');
    const path = input.path;
    const content = input.content;
    const expectedRevision = input.expectedRevision;
    if (path.startsWith('mar-attachment:')) throw new Error('FILE_PATH_ESCAPE');
    return this.serializeMutation(workspace.id, async () => {
      const result = await writeWorkspaceTextFile(workspace.path, path, content, expectedRevision);
      this.onInvalidated(workspace.id);
      return result;
    });
  }

  async search(workspace: NodeWorkspace, input: Record<string, unknown>): Promise<unknown> {
    if (
      typeof input.query !== 'string' ||
      (input.cursor !== undefined && typeof input.cursor !== 'string') ||
      (input.includeDirectories !== undefined && typeof input.includeDirectories !== 'boolean') ||
      (input.waitForIndex !== undefined && typeof input.waitForIndex !== 'boolean') ||
      (input.limit !== undefined &&
        (!Number.isInteger(input.limit) ||
          (input.limit as number) < 1 ||
          (input.limit as number) > 200))
    )
      throw new Error('FILE_SEARCH_LIMIT_EXCEEDED');
    return this.index(workspace).search(
      input.query,
      typeof input.cursor === 'string' ? input.cursor : undefined,
      typeof input.limit === 'number' ? input.limit : undefined,
      input.includeDirectories === true,
      input.waitForIndex !== false
    );
  }

  async mutate(workspace: NodeWorkspace, input: Record<string, unknown>): Promise<unknown> {
    const action = input.action;
    if (
      (action !== 'CREATE_FILE' &&
        action !== 'CREATE_DIRECTORY' &&
        action !== 'MOVE' &&
        action !== 'DELETE') ||
      typeof input.path !== 'string' ||
      (action === 'MOVE' && typeof input.destination !== 'string')
    )
      throw new Error('FILE_MUTATION_INVALID');
    const path = input.path;
    const destination = typeof input.destination === 'string' ? input.destination : undefined;
    if (path.startsWith('mar-attachment:') || destination?.startsWith('mar-attachment:'))
      throw new Error('FILE_PATH_ESCAPE');
    return this.serializeMutation(workspace.id, async () => {
      const result = await mutateWorkspaceFile(
        workspace.path,
        action === 'MOVE' ? { action, path, destination: destination as string } : { action, path }
      );
      this.onInvalidated(workspace.id);
      return result;
    });
  }

  async reveal(workspace: NodeWorkspace, input: Record<string, unknown>): Promise<unknown> {
    if (typeof input.path !== 'string') throw new Error('FILE_REVEAL_INVALID');
    return revealWorkspaceFileInFileManager(workspace.path, input.path);
  }

  private async serializeMutation<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTails.get(workspaceId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    this.mutationTails.set(workspaceId, tail);
    try {
      return await result;
    } finally {
      if (this.mutationTails.get(workspaceId) === tail) this.mutationTails.delete(workspaceId);
    }
  }

  index(workspace: NodeWorkspace) {
    return this.fileIndexes.acquire(workspace.id, workspace.path);
  }

  prepare(workspace: NodeWorkspace, needed: () => boolean): Promise<void> {
    if (!needed()) return Promise.resolve();
    return this.index(workspace).prepare(needed);
  }

  prunePreparations(): void {
    this.fileIndexes.prunePreparations();
  }
  dispose(workspaceId?: string): void {
    this.fileIndexes.dispose(workspaceId);
  }
}

function isFilePreviewAbsolutePath(path: string): boolean {
  return isAbsolute(path) || win32.isAbsolute(path);
}

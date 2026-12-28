import type { FileTransferIntent } from './file-download-action.js';
import {
  conversationFileUrl,
  fileReference,
  fileTarget,
  type ConversationFileReference
} from '../util/conversation-file-reference.js';
import {
  conversationDirectoryDeleteResultSchema,
  conversationFileDeleteResultSchema,
  conversationFilesSchema,
  conversationUploadPreflightResultSchema,
  conversationUploadSchema,
  type ConversationFileProjection,
  type ConversationFilesInput,
  type ConversationFileDeleteResult,
  type ConversationFileReadResult,
  type ConversationUploadPurpose,
  type ConversationUpload
} from '@myagentroam/protocol';
import { errorCode } from '../util/api-error.js';
import type { WorkbenchHttpService } from './workbench-http-service.js';
import type { createConversationFileDownloadService } from './conversation-file-download-service.js';

/** A link can name a directory; only file metadata can start a preview or popup. */
export async function describeConversationLink(
  reader: Pick<ReturnType<typeof createConversationFileReader>, 'describeFile'>,
  reference: ConversationFileReference,
  signal: AbortSignal
) {
  // Directory-only syntax is not a valid logical file request. Keep the original link intact.
  if (typeof reference !== 'string' && /(?:^|\/)(?:\.{1,2})?$/u.test(reference.path)) return;
  try {
    return await reader.describeFile(reference, signal);
  } catch (error) {
    if (typeof reference !== 'string' && errorCode(error) === 'FILE_IS_DIRECTORY') return undefined;
    throw error;
  }
}

interface FileTarget {
  readonly nodeId: string;
  readonly conversationId: string;
}

/** Owns file requests and upload sequences; retiring uploads stops follow-up writes, not accepted commits. */
export function createConversationFileService(options: {
  readonly request: WorkbenchHttpService['request'];
  readonly downloads: ReturnType<typeof createConversationFileDownloadService>;
  readonly sendUploadBody: (
    target: FileTarget & { readonly uploadId: string },
    file: File,
    signal: AbortSignal,
    onProgress: (offset: number) => void
  ) => Promise<void>;
  readonly requireContext: () => FileTarget;
  readonly requireWriteContext: () => FileTarget;
  readonly removeFile: (target: FileTarget, file: ConversationFileProjection) => void;
  readonly acceptFile: (target: FileTarget, file: ConversationFileProjection) => void;
}) {
  let uploads = new AbortController();
  function responseInvalid(): Error {
    return new Error('CONVERSATION_RESPONSE_INVALID');
  }
  function conversationBasePath(target: FileTarget): string {
    return `/api/nodes/${encodeURIComponent(target.nodeId)}/conversations/${encodeURIComponent(target.conversationId)}`;
  }
  async function listFiles(
    context: FileTarget,
    page?: Omit<ConversationFilesInput, 'conversationId'>,
    signal?: AbortSignal
  ) {
    const query = new URLSearchParams();
    if (page) {
      if (page.view === 'search') query.set('query', page.query!);
      else query.set('path', page.path ?? '');
      if (page.cursor) query.set('cursor', page.cursor);
      if (page.view) query.set('view', page.view);
      if (page.refresh) query.set('refresh', '1');
    }
    const parsed = conversationFilesSchema.safeParse(
      await options.request<unknown>(
        `${conversationBasePath(context)}/files${page ? '?' + query.toString() : ''}`,
        signal ? { signal } : undefined
      )
    );
    if (
      !parsed.success ||
      parsed.data.files.some((file) => file.conversationId !== context.conversationId)
    )
      throw responseInvalid();
    return parsed.data;
  }
  async function deleteDirectory(path: string, expectedRevision: string) {
    const context = options.requireWriteContext();
    const result = conversationDirectoryDeleteResultSchema.safeParse(
      await options.request<unknown>(`${conversationBasePath(context)}/directories`, {
        method: 'DELETE',
        body: JSON.stringify({ path, expectedRevision })
      })
    );
    if (!result.success || result.data.deletedPath !== path) throw responseInvalid();
    return context;
  }
  async function deleteFile(
    file: ConversationFileProjection
  ): Promise<ConversationFileDeleteResult> {
    const { id: fileId, deleteRevision } = file;
    const context = options.requireWriteContext();
    if (!deleteRevision) throw new Error('CONVERSATION_FILE_CONFLICT');
    const parsed = conversationFileDeleteResultSchema.safeParse(
      await options.request<unknown>(
        `${conversationBasePath(context)}/files/${encodeURIComponent(fileId)}`,
        {
          method: 'DELETE',
          body: JSON.stringify({ expectedRevision: deleteRevision })
        }
      )
    );
    if (
      !parsed.success ||
      parsed.data.deletedFileId !== fileId ||
      parsed.data.files.some((file) => file.conversationId !== context.conversationId)
    )
      throw responseInvalid();
    options.removeFile(context, file);
    return parsed.data;
  }

  async function uploadFile(
    file: File,
    clientRequestId: string,
    onProgress?: (upload: ConversationUpload) => void,
    signal?: AbortSignal,
    purpose: ConversationUploadPurpose = 'CONVERSATION_FILE'
  ): Promise<ConversationUpload> {
    const context = options.requireWriteContext();
    const lifetime = uploads;
    const bodySignal =
      signal === undefined ? lifetime.signal : AbortSignal.any([signal, lifetime.signal]);
    const requireCurrent = () => {
      lifetime.signal.throwIfAborted();
    };
    const mimeType = file.type.trim() || 'application/octet-stream';
    signal?.throwIfAborted();
    const preflight = conversationUploadPreflightResultSchema.safeParse(
      await options.request<unknown>(`${conversationBasePath(context)}/uploads/preflight`, {
        method: 'POST',
        body: JSON.stringify({
          purpose,
          files: [{ name: file.name, size: file.size, mimeType }]
        }),
        ...(signal === undefined ? {} : { signal })
      })
    );
    if (
      !preflight.success ||
      preflight.data.files.length !== 1 ||
      preflight.data.files[0]?.name !== file.name
    )
      throw responseInvalid();
    if (preflight.data.files[0].status !== 'READY')
      throw new Error(`CONVERSATION_UPLOAD_${preflight.data.files[0].status}`);
    requireCurrent();
    signal?.throwIfAborted();

    // Keep creation observable so a local abort can cancel the returned upload identity.
    let upload = parseUploadResponse(
      await options.request<unknown>(`${conversationBasePath(context)}/uploads`, {
        method: 'POST',
        body: JSON.stringify({
          purpose,
          name: file.name,
          size: file.size,
          mimeType,
          clientRequestId
        })
      }),
      context.conversationId
    );
    requireCurrent();
    // Replaying an uncertain create can return a terminal receipt. Never reopen its stream.
    if (upload.status === 'CANCELLED') {
      onProgress?.(upload);
      throw new Error('UPLOAD_CANCELLED');
    }
    if (upload.status === 'UPLOADING') {
      try {
        bodySignal.throwIfAborted();
        onProgress?.(upload);
        if (upload.receivedBytes < file.size) {
          await options.sendUploadBody(
            {
              nodeId: context.nodeId,
              conversationId: context.conversationId,
              uploadId: upload.uploadId
            },
            file,
            bodySignal,
            (offset) => {
              upload = { ...upload, receivedBytes: offset };
              onProgress?.(upload);
            }
          );
        }
        requireCurrent();
        signal?.throwIfAborted();
        // Once submitted, completion must settle independently of the page's local cancellation.
        upload = parseUploadResponse(
          await options.request<unknown>(
            `${conversationBasePath(context)}/uploads/${encodeURIComponent(upload.uploadId)}/complete`,
            {
              method: 'POST',
              body: '{}'
            }
          ),
          context.conversationId
        );
        requireCurrent();
        if (upload.status !== 'COMPLETED') throw responseInvalid();
      } catch (error) {
        if (lifetime === uploads) {
          const cancelled = await options
            .request(
              `${conversationBasePath(context)}/uploads/${encodeURIComponent(upload.uploadId)}/cancel`,
              { method: 'POST', body: '{}' }
            )
            .then((value) => parseUploadResponse(value, context.conversationId))
            .catch(() => undefined);
          if (cancelled?.status === 'CANCELLED' && cancelled.uploadId === upload.uploadId)
            onProgress?.(cancelled);
        }
        throw error;
      }
    }
    if (upload.file === undefined) throw responseInvalid();
    if (purpose === 'CONVERSATION_FILE') options.acceptFile(context, upload.file);
    onProgress?.(upload);
    return upload;
  }

  return {
    listFiles,
    async searchFiles(query: string, signal: AbortSignal) {
      const { matches } = await listFiles(
        options.requireContext(),
        { view: 'search', query },
        signal
      );
      if (!matches) throw responseInvalid();
      // Composer paths are relative to the Agent's logical /workspace, never a host path.
      return {
        entries: matches.entries.map((entry) => ({ ...entry, path: 'files/' + entry.path })),
        truncated: matches.truncated
      };
    },
    deleteDirectory,
    deleteFile,
    ...createConversationFileReader(options),
    uploadFile,
    clearUploads: () => {
      uploads.abort(new Error('UPLOAD_CANCELLED'));
      uploads = new AbortController();
    }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseUploadResponse(value: unknown, conversationId: string): ConversationUpload {
  if (!record(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, 'upload'))
    throw new Error('CONVERSATION_RESPONSE_INVALID');
  const parsed = conversationUploadSchema.safeParse(value.upload);
  if (!parsed.success || parsed.data.conversationId !== conversationId)
    throw new Error('CONVERSATION_RESPONSE_INVALID');
  return parsed.data;
}

/** Both the selected Chat and a standalone tab resolve reads through the same protocol. */
export function createConversationFileReader(options: {
  requireContext: () => FileTarget;
  downloads: ReturnType<typeof createConversationFileDownloadService>;
}) {
  async function readFile(
    reference: ConversationFileReference,
    offset = 0,
    limit = 512 * 1024,
    signal = new AbortController().signal,
    mode: 'range' | 'whole' = 'range'
  ): Promise<ConversationFileReadResult> {
    const context = options.requireContext();
    const file = await options.downloads.describe(fileTarget(context, reference), signal);
    signal.throwIfAborted();
    // Check the current version, not the projection captured when the tab opened.
    if (mode === 'whole' && (offset !== 0 || file.size > limit))
      throw new Error('CONVERSATION_FILE_TOO_LARGE');
    const bytes = await options.downloads.readRange(context.nodeId, file, offset, limit, signal);
    const nextOffset = offset + bytes.byteLength;
    const eof = nextOffset === file.size;
    return { file, bytes, offset, nextOffset: eof ? null : nextOffset, eof };
  }

  function contentUrl(file: ConversationFileProjection | ConversationFileReference): string {
    const context = options.requireContext();
    if (typeof file !== 'string' && 'conversationId' in file) {
      if (file.conversationId !== context.conversationId)
        throw new Error('CONVERSATION_RESPONSE_INVALID');
      file = fileReference(file);
    }
    return conversationFileUrl(fileTarget(context, file), 'content');
  }

  return {
    readFile,
    contentUrl,
    describeFile: (reference: ConversationFileReference, signal: AbortSignal) => {
      const context = options.requireContext();
      return options.downloads.describe(fileTarget(context, reference), signal);
    },
    downloadFile: (
      reference: ConversationFileReference,
      signal: AbortSignal,
      intent?: FileTransferIntent
    ) => {
      const context = options.requireContext();
      return options.downloads.download(fileTarget(context, reference), signal, intent);
    },
    async previewObjectUrl(reference: ConversationFileReference, signal: AbortSignal) {
      const context = options.requireContext();
      const file = await options.downloads.describe(fileTarget(context, reference), signal);
      return options.downloads.objectUrl(context.nodeId, file, signal);
    }
  };
}

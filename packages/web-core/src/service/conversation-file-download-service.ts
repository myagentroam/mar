import {
  conversationFileProjectionSchema,
  type ConversationFileProjection,
  type ConversationFileStreamInput
} from '@myagentroam/protocol';
import type { ScopedHttpService } from './scoped-http-service.js';
import type { OpenWorkbenchNodeStream } from './workbench-node-connection-service.js';
import {
  receiveFileDownloadBody,
  type WorkspaceDownloadSink
} from './workspace-download-stream.js';
import { downloadWorkspaceFileToBrowser } from './workspace-direct-download-stream-service.js';
import { readWorkspaceFileObjectUrl } from './workspace-direct-object-url-service.js';
import { MAX_BINARY_PREVIEW_BYTES } from '../util/file-preview.js';
import {
  conversationFileUrl,
  fileTarget,
  fileReference,
  type ConversationFileTarget
} from '../util/conversation-file-reference.js';

/** Provides current Hosted file metadata and bytes; its page owns the shared connection and lifetime. */
export function createConversationFileDownloadService(options: {
  readonly http: ScopedHttpService;
  readonly openStream: OpenWorkbenchNodeStream;
  readonly activeWorker?: () => Promise<ServiceWorker | undefined>;
}) {
  async function describe(
    target: ConversationFileTarget,
    signal: AbortSignal
  ): Promise<ConversationFileProjection> {
    const file = conversationFileProjectionSchema.parse(
      await options.http.request<unknown>(conversationFileUrl(target, 'metadata'), { signal })
    );
    if (
      file.conversationId !== target.conversationId ||
      ('path' in target
        ? file.logicalPath !== target.path
        : file.id !== target.fileId || file.logicalPath !== undefined)
    )
      throw new Error('CONVERSATION_RESPONSE_INVALID');
    return file;
  }

  function receive(
    { nodeId, ...source }: ConversationFileTarget,
    sink: WorkspaceDownloadSink,
    signal: AbortSignal,
    range?: ConversationFileStreamInput['range']
  ): Promise<void> {
    return receiveFileDownloadBody(
      () =>
        options.openStream(
          nodeId,
          {
            kind: 'conversation-file-download',
            descriptor: { ...source, ...(range === undefined ? {} : { range }) }
          },
          signal
        ),
      sink,
      range?.length ?? null,
      signal
    );
  }

  async function readRange(
    nodeId: string,
    file: ConversationFileProjection,
    offset: number,
    limit: number,
    signal: AbortSignal
  ): Promise<Uint8Array<ArrayBuffer>> {
    const length = Math.min(limit, file.size - offset);
    if (length < 0) throw new Error('CONVERSATION_FILE_RANGE_INVALID');
    const bytes = new Uint8Array(length);
    let written = 0;
    await receive(
      fileTarget({ nodeId, conversationId: file.conversationId }, fileReference(file)),
      {
        async write(chunk) {
          bytes.set(chunk, written);
          written += chunk.byteLength;
        },
        async close() {},
        async abort() {}
      },
      signal,
      { offset, length }
    );
    return bytes;
  }

  async function download(target: ConversationFileTarget, signal: AbortSignal): Promise<void> {
    const fileName =
      'path' in target
        ? target.path.split('/').at(-1)!
        : (await describe(target, signal)).displayName;
    signal.throwIfAborted();
    await downloadWorkspaceFileToBrowser({
      fileName,
      // Full downloads follow the live stream, not a size observed before opening it.
      size: null,
      ...(options.activeWorker === undefined ? {} : { activeWorker: options.activeWorker }),
      download: (sink, sinkSignal) =>
        receive(
          target,
          sink,
          sinkSignal === undefined ? signal : AbortSignal.any([signal, sinkSignal])
        )
    });
  }

  function objectUrl(
    nodeId: string,
    file: ConversationFileProjection,
    signal: AbortSignal
  ): Promise<string | undefined> {
    if (file.size > MAX_BINARY_PREVIEW_BYTES) return Promise.resolve(undefined);
    return readWorkspaceFileObjectUrl(file.displayName, signal, (sink) => {
      // Enforce the preview budget on the live stream, not equality with an earlier size.
      let remaining = MAX_BINARY_PREVIEW_BYTES;
      return receive(
        fileTarget({ nodeId, conversationId: file.conversationId }, fileReference(file)),
        {
          ...sink,
          write(chunk) {
            remaining -= chunk.byteLength;
            if (remaining < 0) throw new Error('CONVERSATION_FILE_TOO_LARGE');
            return sink.write(chunk);
          }
        },
        signal
      );
    });
  }

  return { describe, readRange, download, objectUrl };
}

import type { FileTransferIntent } from './file-download-action.js';
import { translate } from './locale-preference-service.js';
import { startFileDownload } from './file-download-action.js';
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
import { readBinaryPreview } from './workspace-binary-preview-service.js';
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
  readonly retainDownload?: () => () => void;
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

  async function download(
    target: ConversationFileTarget,
    signal: AbortSignal,
    intent?: FileTransferIntent
  ): Promise<void> {
    signal.throwIfAborted();
    await startFileDownload(
      ['conversation', conversationFileUrl(target, 'content')],
      async (deliver, taskSignal) => {
        // Mobile tasks outlive their preview. Elsewhere the preview owns preparation until handoff.
        const preparation = new AbortController();
        const owner = taskSignal ?? signal;
        const cancel = () => preparation.abort(owner.reason);
        owner.addEventListener('abort', cancel, { once: true });
        const release = options.retainDownload?.();
        try {
          const fileName =
            'path' in target
              ? target.path.split('/').at(-1)!
              : (await describe(target, owner)).displayName;
          owner.throwIfAborted();
          return await deliver({
            fileName,
            signal: preparation.signal,
            onStarted() {
              owner.removeEventListener('abort', cancel);
            },
            // Full downloads follow the live stream, not a size observed before opening it.
            size: null,
            ...(options.activeWorker === undefined ? {} : { activeWorker: options.activeWorker }),
            download: (sink, sinkSignal) => receive(target, sink, sinkSignal ?? preparation.signal)
          });
        } finally {
          owner.removeEventListener('abort', cancel);
          release?.();
        }
      },
      {
        name:
          'path' in target
            ? target.path.split('/').at(-1)!
            : translate('generated.filePreviewDialog.downloadFile'),
        ...intent
      }
    );
  }

  async function objectUrl(nodeId: string, file: ConversationFileProjection, signal: AbortSignal) {
    const target = fileTarget({ nodeId, conversationId: file.conversationId }, fileReference(file));
    return readBinaryPreview(
      file.displayName,
      file.size,
      signal,
      (sink) => receive(target, sink, signal),
      'CONVERSATION_FILE_TOO_LARGE'
    );
  }

  return { describe, readRange, download, objectUrl };
}

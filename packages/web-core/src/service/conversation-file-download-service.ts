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
import { downloadWorkspaceFileToBrowser } from './workspace-direct-download-stream-service.js';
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

  async function download(target: ConversationFileTarget, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await startFileDownload(
      ['conversation', conversationFileUrl(target, 'content')],
      async (onStarted) => {
        // Until handoff the preview may cancel preparation. After that only the
        // browser or the page's connection can end the admitted stream.
        const preparation = new AbortController();
        const cancel = () => preparation.abort(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        const release = options.retainDownload?.();
        try {
          const fileName =
            'path' in target
              ? target.path.split('/').at(-1)!
              : (await describe(target, signal)).displayName;
          signal.throwIfAborted();
          return await downloadWorkspaceFileToBrowser({
            fileName,
            signal: preparation.signal,
            onStarted() {
              signal.removeEventListener('abort', cancel);
              onStarted();
            },
            // Full downloads follow the live stream, not a size observed before opening it.
            size: null,
            ...(options.activeWorker === undefined ? {} : { activeWorker: options.activeWorker }),
            download: (sink, sinkSignal) => receive(target, sink, sinkSignal ?? preparation.signal)
          });
        } finally {
          signal.removeEventListener('abort', cancel);
          release?.();
        }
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

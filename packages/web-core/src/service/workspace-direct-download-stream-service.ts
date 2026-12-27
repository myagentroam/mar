import { createUuid } from '../util/uuid.js';
import type { WorkspaceDownloadSink } from './workspace-download-stream.js';
import {
  readWorkspaceFileObjectUrl,
  revokeWorkspaceDirectObjectUrl,
  triggerBrowserFileDownload
} from './workspace-direct-object-url-service.js';

/** Chooses a browser sink before opening the stream; a failed transfer is never replayed. */
export async function downloadWorkspaceFileToBrowser(input: {
  readonly fileName: string;
  readonly size: number | null;
  readonly signal?: AbortSignal;
  readonly onStarted?: () => void;
  readonly activeWorker?: () => Promise<ServiceWorker | undefined>;
  readonly download: (sink: WorkspaceDownloadSink, signal?: AbortSignal) => Promise<void>;
}): Promise<'COMPLETED' | 'CANCELLED'> {
  const worker = await input.activeWorker?.();
  input.signal?.throwIfAborted();
  if (worker !== undefined) {
    const target = await createWorkspaceDirectDownloadStream(
      input.fileName,
      input.size,
      async () => worker,
      input.signal,
      input.onStarted
    );
    try {
      target.signal.throwIfAborted();
      await input.download(target.sink, target.signal);
      return 'COMPLETED';
    } catch (error) {
      await target.sink.abort().catch(() => undefined);
      if (target.cancelled()) return 'CANCELLED';
      throw error;
    }
  }

  const url = await readWorkspaceFileObjectUrl(input.fileName, input.signal, (sink) =>
    input.download(sink, input.signal)
  );
  try {
    input.signal?.throwIfAborted();
    triggerBrowserFileDownload(url, input.fileName);
    // The browser may resolve the object URL after the anchor's click task.
    setTimeout(() => revokeWorkspaceDirectObjectUrl(url), 60_000);
    return 'COMPLETED';
  } catch (error) {
    revokeWorkspaceDirectObjectUrl(url);
    throw error;
  }
}

export interface WorkspaceDirectDownloadStream {
  readonly sink: {
    write(bytes: Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
  };
  readonly signal: AbortSignal;
  cancelled(): boolean;
}

const DOWNLOAD_PATH = '/__mar_direct_download__/';
const CONTROL_TIMEOUT_MS = 5_000;
const BACKPRESSURE_TIMEOUT_MS = 30_000;

export async function createWorkspaceDirectDownloadStream(
  fileName: string,
  size: number | null,
  activeWorker: () => Promise<ServiceWorker | undefined>,
  owner?: AbortSignal,
  onStarted?: () => void
): Promise<WorkspaceDirectDownloadStream> {
  const worker = await activeWorker();
  if (worker === undefined) throw new Error('DIRECT_DOWNLOAD_STREAM_UNAVAILABLE');
  owner?.throwIfAborted();
  const channel = new MessageChannel();
  const id = createUuid().replaceAll('-', '');
  const abortController = new AbortController();
  // A blocked write belongs to both the browser download and the owning view.
  const signal = owner ? AbortSignal.any([owner, abortController.signal]) : abortController.signal;
  let downloadStarted = false;
  let streamClosed = false;
  let wasCancelled = false;
  let downloadFrame: HTMLIFrameElement | undefined;
  // The transfer writes serially. Pull credit can arrive before a write, but
  // only the worker can confirm that it accepted the final close (even for zero bytes).
  let credit = false;
  type Reply = 'created' | 'pull' | 'finished';
  let pending: { type: Reply; resolve: () => void } | undefined;
  function waitFor(type: Reply): Promise<void> {
    signal.throwIfAborted();
    if (type === 'pull' && credit) {
      credit = false;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () =>
          abortController.abort(
            new Error(
              type === 'pull'
                ? 'DIRECT_DOWNLOAD_BACKPRESSURE_TIMEOUT'
                : 'DIRECT_DOWNLOAD_STREAM_TIMEOUT'
            )
          ),
        type === 'created' ? CONTROL_TIMEOUT_MS : BACKPRESSURE_TIMEOUT_MS
      );
      const cleanup = () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        pending = undefined;
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      pending = {
        type,
        resolve: () => {
          cleanup();
          resolve();
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  channel.port1.onmessage = (event: MessageEvent<unknown>) => {
    const value = event.data as { type?: unknown; reason?: unknown };
    if (value.type === 'cancel') {
      wasCancelled = value.reason === 'DIRECT_DOWNLOAD_CANCELLED';
      // Only a browser cancellation is silent. A failed handoff must reach the preview.
      const reason =
        typeof value.reason === 'string' ? value.reason : 'DIRECT_DOWNLOAD_NOT_STARTED';
      abortController.abort(
        wasCancelled ? new DOMException(reason, 'AbortError') : new Error(reason)
      );
      removeDownloadFrame();
    } else if (pending && pending.type === value.type) pending.resolve();
    else if (value.type === 'pull') credit = true;
  };
  worker.postMessage(
    {
      type: 'direct-download.create',
      id,
      fileName,
      size
    },
    [channel.port2]
  );
  try {
    await waitFor('created');
  } catch (error) {
    abort();
    throw error;
  }

  function startDownload(): void {
    if (downloadStarted) return;
    downloadStarted = true;
    const frameName = `mar-direct-download-${id}`;
    const frame = document.createElement('iframe');
    frame.name = frameName;
    frame.style.display = 'none';
    document.body.append(frame);
    downloadFrame = frame;
    const anchor = document.createElement('a');
    anchor.href = `${DOWNLOAD_PATH}${id}`;
    anchor.target = frameName;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }

  function removeDownloadFrame(delay = 0): void {
    const frame = downloadFrame;
    downloadFrame = undefined;
    if (frame !== undefined) setTimeout(() => frame.remove(), delay);
  }

  function abort() {
    if (streamClosed) return;
    streamClosed = true;
    abortController.abort();
    channel.port1.postMessage({ type: 'abort' });
    channel.port1.close();
    removeDownloadFrame();
  }

  return {
    signal,
    cancelled: () => wasCancelled,
    sink: {
      async write(bytes) {
        if (streamClosed) throw new Error('DIRECT_DOWNLOAD_STREAM_CLOSED');
        startDownload();
        await waitFor('pull');
        signal.throwIfAborted();
        const buffer = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ) as ArrayBuffer;
        channel.port1.postMessage({ type: 'chunk', bytes: buffer }, [buffer]);
        // Worker registration alone does not mean the browser requested the file.
        onStarted?.();
        onStarted = undefined;
      },
      async close() {
        if (streamClosed) return;
        startDownload();
        channel.port1.postMessage({ type: 'close' });
        await waitFor('finished');
        streamClosed = true;
        channel.port1.close();
        removeDownloadFrame(1000);
      },
      async abort() {
        abort();
      }
    }
  };
}

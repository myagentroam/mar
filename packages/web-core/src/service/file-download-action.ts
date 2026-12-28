import { downloadWorkspaceFileToBrowser } from './workspace-direct-download-stream-service.js';
import { shareFromPreview } from './preview-file-share.js';
import type { WorkspaceDownloadSink } from './workspace-download-stream.js';
import {
  beginTransfer,
  dismissTransfer,
  finishTransfer,
  reserveDownload,
  isDownloading,
  downloads,
  failTransfer,
  type TransferOptions
} from './mobile-file-transfer.js';
import { errorMessage } from '../util/error-presentation.js';
import { translate } from './locale-preference-service.js';
import { showMessage } from './message-feedback-service.js';

export interface FileTransferIntent {
  readonly sharePreview: symbol | undefined;
  readonly size: number | undefined;
}
type BrowserInput = Parameters<typeof downloadWorkspaceFileToBrowser>[0];
export type Deliver = (input: BrowserInput) => Promise<TransferResult>;
type TransferResult = 'COMPLETED' | 'CANCELLED';

export type Transfer = (deliver: Deliver, signal?: AbortSignal) => Promise<TransferResult>;
/** Release the initiating control at handoff, but observe the transfer until it settles. */
export async function startFileDownload(
  identity: readonly unknown[],
  transfer: Transfer,
  options?: TransferOptions
): Promise<'STARTED' | 'DUPLICATE' | 'FAILED' | TransferResult> {
  if (options?.sharePreview) return shareFromPreview(options.sharePreview, options.name, transfer);
  const key = JSON.stringify(identity);
  if (isDownloading(key)) {
    if (!downloads.value.some((task) => task.key === key))
      showMessage(translate('filePreview.downloadInProgress'), 'info');
    return 'DUPLICATE';
  }
  const task =
    options && beginTransfer(key, options, () => startFileDownload(identity, transfer, options));
  // Workbench rows outlive preview controls; standalone downloads retain source ownership.
  const owner = task?.controller.signal;
  const reservation = reserveDownload(key, task);
  let started = false;
  const handoff = Promise.withResolvers<'STARTED'>();
  function onStarted() {
    started = true;
    handoff.resolve('STARTED');
  }
  // Sources supply authorized bytes. Only this action selects a destination and owns task feedback.
  const deliver: Deliver = async (input) => {
    if (!reservation.current()) return 'CANCELLED';
    const startedByBrowser = () => {
      input.onStarted?.();
      onStarted();
    };
    if (task) {
      task.name = input.fileName;
      task.size = input.size;
    }
    const signal =
      !owner && input.signal
        ? AbortSignal.any([input.signal, reservation.signal])
        : reservation.signal;
    signal.throwIfAborted();
    const download = (sink: WorkspaceDownloadSink, sinkSignal = signal) =>
      input.download(
        {
          async write(bytes) {
            await sink.write(bytes);
            if (task) task.receivedBytes += bytes.byteLength;
          },
          close: () => sink.close(),
          abort: () => sink.abort()
        },
        sinkSignal
      );
    return downloadWorkspaceFileToBrowser({
      ...input,
      signal,
      onStarted: startedByBrowser,
      download
    });
  };
  async function run() {
    try {
      const result = await transfer(deliver, owner);
      if (!reservation.current()) return 'CANCELLED' as const;
      if (task) {
        if (task.controller.signal.aborted) return 'CANCELLED' as const;
        if (result === 'CANCELLED') dismissTransfer(task);
        else finishTransfer(task);
      }
      return result;
    } catch (error) {
      if (!reservation.current()) return 'CANCELLED' as const;
      if (task) {
        if (task.controller.signal.aborted) return 'CANCELLED' as const;
        failTransfer(task, error);
        return 'FAILED' as const;
      }
      if (!started) throw error;
      showMessage(
        errorMessage(error, translate('filePreview.downloadInterrupted')),
        'error',
        error
      );
      return 'STARTED' as const;
    } finally {
      reservation.stop();
    }
  }
  return Promise.race([handoff.promise, run()]);
}

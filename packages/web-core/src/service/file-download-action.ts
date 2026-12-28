import { downloadWorkspaceFileToBrowser } from './workspace-direct-download-stream-service.js';
import {
  readWorkspaceFileObjectUrl,
  revokeWorkspaceDirectObjectUrl
} from './workspace-direct-object-url-service.js';
import type { WorkspaceDownloadSink } from './workspace-download-stream.js';
import {
  transferFeedback,
  usePreparedShare,
  beginTransfer,
  dismissTransfer,
  finishTransfer,
  type TransferOptions
} from './mobile-file-transfer.js';
import { errorMessage } from '../util/error-presentation.js';
import { translate } from './locale-preference-service.js';
import { showMessage } from './message-feedback-service.js';

// A page can reach the same authorized file through multiple views. Only the
// transfer owns this reservation; dismissing a preview must not release it.
const active = new Map<string, AbortSignal | undefined>();
export interface FileTransferIntent {
  readonly sharePreview: symbol | undefined;
  readonly size: number | undefined;
}
type BrowserInput = Parameters<typeof downloadWorkspaceFileToBrowser>[0];
export type Deliver = (input: BrowserInput) => Promise<TransferResult>;
type TransferResult = 'COMPLETED' | 'CANCELLED';

/** Release the initiating control at handoff, but observe the transfer until it settles. */
export function startFileDownload(
  identity: readonly unknown[],
  transfer: Transfer,
  options?: TransferOptions
) {
  return runDownload(identity, transfer, options, false);
}
type Transfer = (deliver: Deliver, signal?: AbortSignal) => Promise<TransferResult>;
async function runDownload(
  identity: readonly unknown[],
  transfer: Transfer,
  options: TransferOptions | undefined,
  retrying: boolean
): Promise<'STARTED' | 'DUPLICATE' | 'FAILED' | TransferResult> {
  const key = JSON.stringify(options?.sharePreview ? ['share', ...identity] : identity);
  const sharing = options?.sharePreview && usePreparedShare(key, options.sharePreview);
  if (sharing) {
    await sharing;
    return 'STARTED';
  }
  if (active.has(key) && !active.get(key)?.aborted) {
    showMessage(translate('filePreview.downloadInProgress'), 'info');
    return 'DUPLICATE';
  }
  const task =
    options &&
    beginTransfer(key, options, () => runDownload(identity, transfer, options, true), retrying);
  // A cancelled mobile stream can still be unwinding when its replacement starts.
  const owner = task?.controller.signal;
  active.set(key, owner);
  let started = false;
  const handoff = Promise.withResolvers<'STARTED'>();
  function onStarted() {
    started = true;
    showMessage(translate('filePreview.downloadStarted'), 'info');
    handoff.resolve('STARTED');
  }
  // Sources supply authorized bytes. Only this action selects a destination and owns task feedback.
  const deliver: Deliver = async (input) => {
    const startedByBrowser = () => {
      input.onStarted?.();
      onStarted();
    };
    if (!task) return downloadWorkspaceFileToBrowser({ ...input, onStarted: startedByBrowser });
    task.name = input.fileName;
    task.size = input.size ?? task.size;
    const signal = task.controller.signal;
    signal.throwIfAborted();
    const download = (sink: WorkspaceDownloadSink, sinkSignal = signal) =>
      input.download(
        {
          async write(bytes) {
            await sink.write(bytes);
            task.receivedBytes += bytes.byteLength;
          },
          close: () => sink.close(),
          abort: () => sink.abort()
        },
        sinkSignal
      );
    if (task.sharePreview) {
      const url = await readWorkspaceFileObjectUrl(input.fileName, signal, download);
      // Cancellation can win between object URL creation and transfer of ownership.
      if (signal.aborted) {
        revokeWorkspaceDirectObjectUrl(url);
        return 'CANCELLED';
      }
      task.url = url;
      return 'COMPLETED';
    }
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
      if (task) {
        if (task.controller.signal.aborted) return 'CANCELLED' as const;
        if (result === 'CANCELLED') dismissTransfer(task);
        else finishTransfer(task);
      }
      // Empty streams and staged files have no first chunk at the browser bridge.
      if (!started && !task?.sharePreview && result === 'COMPLETED')
        showMessage(translate('filePreview.downloadStarted'), 'info');
      return result;
    } catch (error) {
      if (task) {
        if (task.controller.signal.aborted) return 'CANCELLED' as const;
        task.status = 'failed';
        transferFeedback(translate('activityCenter.transferFailed'), error);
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
      if (active.get(key) === owner) active.delete(key);
    }
  }
  return Promise.race([handoff.promise, run()]);
}

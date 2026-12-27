import { errorMessage } from '../util/error-presentation.js';
import { translate } from './locale-preference-service.js';
import { showMessage } from './message-feedback-service.js';

// A page can reach the same authorized file through multiple views. Only the
// transfer owns this reservation; dismissing a preview must not release it.
const active = new Set<string>();
type TransferResult = 'COMPLETED' | 'CANCELLED';

/** Release the initiating control at handoff, but observe the transfer until it settles. */
export async function startFileDownload(
  identity: readonly unknown[],
  transfer: (onStarted: () => void) => Promise<TransferResult>
): Promise<'STARTED' | 'DUPLICATE' | TransferResult> {
  const key = JSON.stringify(identity);
  if (active.has(key)) {
    showMessage(translate('filePreview.downloadInProgress'), 'info');
    return 'DUPLICATE';
  }
  active.add(key);
  let started = false;
  const handoff = Promise.withResolvers<'STARTED'>();
  function onStarted() {
    started = true;
    showMessage(translate('filePreview.downloadStarted'), 'info');
    handoff.resolve('STARTED');
  }
  async function run() {
    try {
      const result = await transfer(onStarted);
      // Empty streams and staged files have no first chunk at the browser bridge.
      if (!started && result === 'COMPLETED')
        showMessage(translate('filePreview.downloadStarted'), 'info');
      return result;
    } catch (error) {
      if (!started) throw error;
      showMessage(
        errorMessage(error, translate('filePreview.downloadInterrupted')),
        'error',
        error
      );
      return 'STARTED' as const;
    } finally {
      active.delete(key);
    }
  }
  return Promise.race([handoff.promise, run()]);
}

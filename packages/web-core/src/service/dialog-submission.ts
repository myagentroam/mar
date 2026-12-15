import { ref } from 'vue';
import { errorCode } from '../util/api-error.js';
import { translate } from './locale-preference-service.js';

/** Bound one validation/write attempt. Owner teardown must not cancel an issued account write. */
export function useDialogSubmission() {
  const doing = ref(false);
  async function run(submit: (signal: AbortSignal) => Promise<void>) {
    if (doing.value) return false;
    doing.value = true;
    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException('Submission timed out', 'TimeoutError');
        reject(error);
        deadline.abort(error);
      }, 30_000);
    });
    try {
      await Promise.race([submit(deadline.signal), timeout]);
      return true;
    } finally {
      clearTimeout(timer!);
      doing.value = false;
    }
  }
  return { doing, run };
}

export function submissionUnknown(error: unknown) {
  const code = errorCode(error);
  return (
    (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) ||
    code === 'NETWORK_UNAVAILABLE' ||
    code === 'REQUEST_TIMEOUT' ||
    code === 'BROWSER_OUTCOME_UNKNOWN'
  );
}
export function submissionError(error: unknown, format: (cause: unknown) => string) {
  return submissionUnknown(error) ? translate('common.submissionUnknown') : format(error);
}

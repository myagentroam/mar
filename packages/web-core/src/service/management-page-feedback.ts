import { isAccessDenied } from '../util/api-error.js';
import { computed, ref, watch, type Ref } from 'vue';
import { translate } from './locale-preference-service.js';
import { errorMessage } from '../util/error-presentation.js';
import { showMessage } from './message-feedback-service.js';

/** Empty reads and incremental retries have local owners. Only foreground reads of existing rows notify. */
export function watchManagementPageFailure(page: {
  readonly failure: Readonly<
    Ref<
      | {
          readonly error: unknown;
          readonly incremental: boolean;
          readonly background?: boolean;
          readonly page?: number;
        }
      | undefined
    >
  >;
  readonly result?: Readonly<Ref<{ readonly page: number } | undefined>>;
  readonly mobileViewport: Readonly<Ref<boolean>>;
}): void {
  watch(
    page.failure,
    (failure) => {
      if (
        !failure ||
        (page.result && !page.result.value) ||
        failure.background ||
        (page.mobileViewport.value && failure.incremental)
      )
        return;
      const changingPage = !page.result || failure.page !== page.result.value?.page;
      showMessage(
        changingPage ? errorMessage(failure.error) : translate('common.refreshFailed'),
        'error',
        failure.error
      );
    },
    { flush: 'sync' }
  );
}

/** Unpaged lists own their snapshots and sequencing. Report only settled, current reads here. */
export function createListReadFeedback() {
  const state = ref<'initial' | 'ready' | 'failed' | 'stale'>('initial');
  return {
    failed: computed(() => state.value === 'failed'),
    stale: computed(() => state.value === 'stale'),
    ready: computed(() => state.value === 'ready' || state.value === 'stale'),
    reset() {
      state.value = 'initial';
    },
    succeeded() {
      state.value = 'ready';
    },
    rejected(error: unknown, afterWrite = false) {
      if (isAccessDenied(error)) state.value = 'initial';
      if (state.value === 'initial' || state.value === 'failed') state.value = 'failed';
      else if (afterWrite) state.value = 'stale';
      else showMessage(translate('common.refreshFailed'), 'error', error);
    }
  };
}

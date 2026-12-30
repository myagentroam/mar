import { effectScope, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { translate } from '../../src/service/locale-preference-service.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import { watchManagementPageFailure } from '../../src/service/management-page-feedback.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));

describe('management page failure feedback', () => {
  it('reports manual refresh failures only after a successful read and leaves retries local', () => {
    const result = ref<{ page: number }>();
    const failure = ref<{
      error: unknown;
      incremental: boolean;
      page: number;
      background?: boolean;
    }>();
    const mobileViewport = ref(false);
    const scope = effectScope();
    scope.run(() => watchManagementPageFailure({ failure, mobileViewport, result }));
    const error = new Error('List failed');

    failure.value = { error, page: 1, incremental: false };
    expect(showMessage).not.toHaveBeenCalled();
    result.value = { page: 1 };
    failure.value = { error, page: 1, incremental: false, background: true };
    expect(showMessage).not.toHaveBeenCalled();
    failure.value = { error, page: 1, incremental: false };
    expect(showMessage).toHaveBeenCalledWith(translate('common.refreshFailed'), 'error', error);
    vi.mocked(showMessage).mockClear();
    mobileViewport.value = true;
    failure.value = { error, page: 1, incremental: true };
    expect(showMessage).not.toHaveBeenCalled();
    failure.value = { error, page: 1, incremental: false };
    expect(showMessage).toHaveBeenCalledWith(translate('common.refreshFailed'), 'error', error);
    scope.stop();
  });
});

import type { FormInstance } from '@myagentroam/mar-ui/form';
import { onScopeDispose, ref, watch, type Ref } from 'vue';
import { MarMessageBox, type MarMessageBoxOptions } from './message-box-service.js';

/** Scope confirmations and form submissions to one writable session of the source page. */
export function createCatalogDialogService(writable: () => boolean, busy: () => boolean) {
  const saving = ref(false);
  let lifetime = new AbortController();
  watch(
    writable,
    (allowed) => {
      if (allowed) lifetime = new AbortController();
      else lifetime.abort();
    },
    { flush: 'sync' }
  );
  onScopeDispose(() => lifetime.abort());

  function canSubmit(signal: AbortSignal) {
    return !signal.aborted && writable() && !busy();
  }

  async function confirm(message: string, title: string, options: MarMessageBoxOptions) {
    const { signal } = lifetime;
    if (saving.value || !canSubmit(signal)) return false;
    await MarMessageBox.confirm(message, title, { ...options, signal });
    // The dialog may already have settled when its owner is invalidated.
    return !saving.value && canSubmit(signal);
  }

  function beforeClose(done: () => void) {
    if (!saving.value) done();
  }

  async function submit(
    form: Ref<FormInstance | undefined>,
    open: Ref<boolean>,
    operation: (close: () => void) => Promise<void>
  ) {
    const current = form.value;
    const { signal } = lifetime;
    if (!current || saving.value || !open.value || !canSubmit(signal)) return;
    saving.value = true;
    try {
      if (!(await current.validate().catch(() => false))) return;
      // Validation can outlive a source change, a permission change or the dialog itself.
      if (form.value !== current || !open.value || !canSubmit(signal)) return;
      // A failed reread must not offer to repeat a write that already succeeded.
      await operation(() => {
        if (form.value === current) open.value = false;
      });
    } finally {
      saving.value = false;
    }
  }
  return { saving, beforeClose, submit, confirm };
}

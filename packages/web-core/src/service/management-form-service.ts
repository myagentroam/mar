import type { FormInstance } from '@myagentroam/mar-ui/form';
import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue';
import { MarMessageBox, type MarMessageBoxOptions } from './message-box-service.js';

/** Scope confirmations and form submissions to one writable session of a management page. */
export function createManagementFormService(
  writable: () => boolean,
  busy: () => boolean = () => false
) {
  // A submitted write can finish after navigation. Its feedback belongs to the page,
  // independently of whether the page is still writable.
  const scope = getCurrentScope();
  const isActive = () => scope?.active === true;
  const saving = ref(false);
  let confirming = false;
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
    if (confirming || saving.value || !canSubmit(signal)) return false;
    // Keep the invoker focusable while the modal owns interaction.
    confirming = true;
    try {
      await MarMessageBox.confirm(message, title, { ...options, signal });
      return canSubmit(signal);
    } finally {
      confirming = false;
    }
  }

  async function submit(
    form: Ref<FormInstance | undefined>,
    open: Ref<boolean> | undefined,
    operation: (close: () => boolean) => Promise<void>
  ) {
    const current = form.value;
    const { signal } = lifetime;
    const valid = () => form.value === current && open?.value !== false && canSubmit(signal);
    if (!current || confirming || saving.value || !valid()) return;
    saving.value = true;
    try {
      if (!(await current.validate().catch(() => false))) return;
      // Validation can outlive a source change, a permission change or the dialog itself.
      if (!valid()) return;
      // A failed reread must not offer to repeat a write that already succeeded.
      await operation(() => {
        if (!isActive() || !open?.value || form.value !== current) return false;
        open.value = false;
        return true;
      });
    } finally {
      saving.value = false;
    }
  }
  return { saving, submit, confirm, isActive };
}

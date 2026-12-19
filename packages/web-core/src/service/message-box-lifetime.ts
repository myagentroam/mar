import { onScopeDispose, watch, type WatchSource } from 'vue';

/** A pending dialog belongs to its setup scope and, when supplied, the current target.
 * Read the signal when opening the dialog. Submitted writes keep their own lifetime. */
export function useMessageBoxSignal(...target: WatchSource[]) {
  let owner = new AbortController();
  if (target.length) {
    watch(
      target,
      () => {
        owner.abort();
        owner = new AbortController();
      },
      { flush: 'sync' }
    );
  }
  // Standalone service consumers can run outside a Vue scope.
  onScopeDispose(() => owner.abort(), true);
  return () => owner.signal;
}

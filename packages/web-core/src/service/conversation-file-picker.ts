import { computed, ref, watch } from 'vue';

/** Keep only an open native chooser across the Watch suspension caused by a mobile picker.
 * The selection is local until the same target is writable again; never replay an upload. */
export function useConversationFilePicker(options: {
  target: () => string;
  watchId: () => string | undefined;
  writable: () => boolean;
  failed: () => boolean;
  accept: (files: File[]) => void;
}) {
  const key = ref(0);
  const phase = ref<'idle' | 'open' | 'resuming'>('idle');
  let pending: File[] | undefined;

  function reset() {
    phase.value = 'idle';
    pending = undefined;
  }
  function invalidate() {
    reset();
    key.value++;
  }
  watch(options.target, invalidate, { flush: 'sync' });
  watch(
    options.failed,
    (failed) => {
      if (failed) invalidate();
    },
    { flush: 'sync' }
  );
  watch(
    options.watchId,
    (id, previous) => {
      if (phase.value === 'open' && id === undefined && document.visibilityState === 'hidden') {
        phase.value = 'resuming';
        return;
      }
      if (phase.value === 'resuming' && previous === undefined && id !== undefined) return;
      invalidate();
    },
    { flush: 'sync' }
  );

  function deliver() {
    if (!pending || !options.writable()) return;
    const files = pending;
    reset();
    options.accept(files);
  }
  watch(options.writable, deliver);

  return computed(() => {
    const generation = key.value;
    const watchId = options.watchId();
    return {
      key: generation,
      disabled: phase.value === 'idle' && !options.writable(),
      open() {
        phase.value = 'open';
      },
      cancel: reset,
      change(event: Event) {
        if (
          generation !== key.value ||
          (phase.value !== 'resuming' && watchId !== options.watchId())
        )
          return;
        const input = event.target as HTMLInputElement;
        const files = Array.from(input.files ?? []);
        input.value = '';
        if (!files.length || (phase.value !== 'resuming' && !options.writable())) return reset();
        pending = files;
        deliver();
      }
    };
  });
}
